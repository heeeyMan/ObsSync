// The browser build hashes a packed repository on the renderer. Concurrent
// reads of objects from the same pack must share one integrity verification.
// Import the browser build explicitly: the Node build uses a synchronous,
// chunked SHA-1 implementation and would not reproduce the WebCrypto race.
import assert from "node:assert/strict";
import { randomBytes, webcrypto } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import git from "../node_modules/isomorphic-git/index.js";

if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: webcrypto });
const dir = await mkdtemp(join(tmpdir(), "gitsync-pack-checksum-"));
const subtle = globalThis.crypto.subtle;
const originalDigest = subtle.digest;

try {
	await git.init({ fs, dir, defaultBranch: "main" });
	const blobs = new Map();
	for (let i = 0; i < 24; i++) {
		const blob = randomBytes(4096 + i);
		const oid = await git.writeBlob({ fs, dir, blob });
		blobs.set(oid, blob);
	}
	const oids = [...blobs.keys()];
	const { filename } = await git.packObjects({ fs, dir, oids, write: true });
	const filepath = `.git/objects/pack/${filename}`;
	await git.indexPack({ fs, dir, filepath });
	for (const oid of oids) {
		// Force readObject to find the objects in the pack, not as loose blobs.
		await unlink(join(dir, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
	}
	const pack = await readFile(join(dir, filepath));
	const payloadLength = pack.length - 20;
	let payloadChecks = 0;
	subtle.digest = async function (algorithm, data) {
		if (algorithm === "SHA-1" && data.byteLength === payloadLength) {
			payloadChecks++;
			// Keep the check in flight while the other object reads arrive.
			await new Promise(resolve => setTimeout(resolve, 25));
		}
		return originalDigest.call(this, algorithm, data);
	};

	const cache = {};
	const results = await Promise.all(oids.map(oid => git.readObject({ fs, dir, oid, cache })));
	for (let i = 0; i < results.length; i++) {
		assert.deepEqual(Buffer.from(results[i].object), blobs.get(oids[i]));
	}
	console.log(`Concurrent packed reads: ${payloadChecks} full-payload checksum(s) for ${oids.length} objects`);
	assert.equal(payloadChecks, 1, "concurrent readers must share one pack verification");
	await git.readObject({ fs, dir, oid: oids[0], cache });
	assert.equal(payloadChecks, 1, "verified packs must not be rehashed within the cache");

	// Keep the index and trailer unchanged, but damage one byte in the fixture.
	// No reader may continue when the shared verification rejects.
	const corrupted = Buffer.from(pack);
	corrupted[12] ^= 0x01;
	await writeFile(join(dir, filepath), corrupted);
	payloadChecks = 0;
	const freshCache = {};
	const failures = await Promise.allSettled(oids.map(oid => git.readObject({ fs, dir, oid, cache: freshCache })));
	for (const result of failures) {
		assert.equal(result.status, "rejected");
		assert.match(String(result.reason), /Packfile payload corrupted/);
	}
	assert.equal(payloadChecks, 1, "corrupt packs must also share the rejected verification");
	console.log("Corrupt pack: all concurrent readers rejected after one checksum");
} finally {
	subtle.digest = originalDigest;
	await rm(dir, { recursive: true, force: true });
}
