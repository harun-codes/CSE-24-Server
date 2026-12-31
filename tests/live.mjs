import assert from "node:assert/strict";

const hosts = [
  "studymate-cse24-api.onrender.com",
  "studymate-cse24.vercel.app",
];

const checks = [
  [
    "health",

    d =>
      d.service === "studymate" &&
      d.status === "ok",
  ],

  [
    "ready",

    d =>
      d.database === "connected",
  ],

  [
    "courses",

    d =>
      Array.isArray(d.courses),
  ],

  [
    "auth/providers",

    d =>
      d.google === true,
  ],
];

console.log(
  "\nSTUDYMATE LIVE MONITORING\n"
);

let passed = 0;
let failed = 0;

for (const host of hosts) {
  console.log("\nChecking:", host);

  for (const [path, valid] of checks) {
    const start = Date.now();

    try {
      const response = await fetch(
        "https://" + host + "/api/" + path,

        {
          signal: AbortSignal.timeout(100000),
          redirect: "error",
        }
      );

      assert.equal(
        response.status,
        200
      );

      const data = await response.json();

      assert.ok(
        valid(data),
        "Unexpected API response"
      );

      passed++;

      console.log(
        "PASS",
        path,
        Date.now() - start,
        "ms"
      );
    } catch (error) {
      failed++;

      console.error(
        "FAIL",
        path,
        error.message
      );

      process.exitCode = 1;
    }
  }
}

console.log("\n==============================");
console.log("Passed:", passed);
console.log("Failed:", failed);
console.log("==============================");

if (failed === 0) {
  console.log("All public API checks passed.");
} else {
  console.log("Review failed API checks.");
}
