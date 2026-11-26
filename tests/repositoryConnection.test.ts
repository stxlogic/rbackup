import assert from "node:assert/strict";
import { isMissingRepository, pendingPasswordFile } from "../src/repositoryConnection.ts";

assert.equal(isMissingRepository(10, "Fatal: repository does not exist: stat /backup/config: no such file or directory"), true);
assert.equal(isMissingRepository(10, "Fatal: repository does not exist: NoSuchKey: The specified key does not exist."), true);
assert.equal(isMissingRepository(10, "Fatal: repository does not exist: unable to open config file"), false);
assert.equal(isMissingRepository(10, "Fatal: repository does not exist: NoSuchBucket"), false);
assert.equal(isMissingRepository(10, "Fatal: repository does not exist: AccessDenied: no such file"), false);
assert.equal(isMissingRepository(1, "SSH: connect to host backup.example.com: Connection refused"), false);
assert.equal(isMissingRepository(12, "Fatal: wrong password or no key found"), false);
assert.equal(isMissingRepository(130, "Cancelled"), false);

const staged = JSON.stringify({ repository: "/backup", passwordFile: "/private/staged" });
assert.equal(pendingPasswordFile(staged, "/backup"), "/private/staged");
assert.equal(pendingPasswordFile(staged, "/different"), "");
assert.equal(pendingPasswordFile("invalid json", "/backup"), "");
