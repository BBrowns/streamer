import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";

const require = createRequire(import.meta.url);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const semver = require("semver");

function readLockfile() {
  return JSON.parse(
    readFileSync(resolve(repoRoot, "package-lock.json"), "utf8"),
  );
}

test("Electron download cache policy resolves the maintained compatible release", () => {
  const { packages } = readLockfile();
  const entries = Object.entries(packages).filter(
    ([path]) =>
      path === "node_modules/http-cache-semantics" ||
      path.endsWith("/node_modules/http-cache-semantics"),
  );
  assert.ok(entries.length > 0);
  for (const [, info] of entries) assert.equal(info.version, "4.3.0");
  const CachePolicy = require("http-cache-semantics");
  const request = {
    url: "https://example.invalid/asset",
    method: "GET",
    headers: {},
  };
  const policy = new CachePolicy(request, {
    status: 200,
    headers: { "cache-control": "public, max-age=600" },
  });
  assert.equal(policy.storable(), true);
  assert.equal(policy.satisfiesWithoutRevalidation(request), true);
  assert.equal(CachePolicy.fromObject(policy.toObject()).storable(), true);
});

test("maintained transitive utilities preserve their consumer APIs", () => {
  const proxyAddr = require("proxy-addr");
  assert.equal(proxyAddr.compile("loopback")("127.0.0.1"), true);
  assert.equal(proxyAddr.compile("loopback")("192.0.2.1"), false);
  const shellQuote = require("shell-quote");
  const tokens = ["tool", "two words", "quoted'value"];
  assert.deepEqual(shellQuote.parse(shellQuote.quote(tokens)), tokens);
  const { SourceMapGenerator, SourceMapConsumer } = require("source-map-js");
  const generator = new SourceMapGenerator({ file: "compiled.js" });
  generator.addMapping({
    generated: { line: 1, column: 0 },
    original: { line: 2, column: 3 },
    source: "source.js",
  });
  const consumer = new SourceMapConsumer(generator.toJSON());
  assert.deepEqual(consumer.originalPositionFor({ line: 1, column: 0 }), {
    source: "source.js",
    line: 2,
    column: 3,
    name: null,
  });
});

test("Vitest workspaces and coverage resolve one exact compatible version", () => {
  const { packages } = readLockfile();
  const vitest = packages["node_modules/vitest"];
  const coverage = packages["node_modules/@vitest/coverage-v8"];
  assert.equal(coverage.peerDependencies.vitest, vitest.version);
  for (const workspace of [
    "server",
    "packages/shared",
    "packages/stream-server",
  ]) {
    assert.equal(packages[workspace].devDependencies.vitest, vitest.version);
  }
  for (const [path, info] of Object.entries(packages)) {
    if (path.endsWith("/node_modules/vitest")) {
      assert.equal(info.version, vitest.version);
    }
  }
});

test("Expo config tooling generates valid Xcode project UUIDs", () => {
  const xcode = require("xcode");
  const lockfile = readLockfile();
  const xcodePackage = lockfile.packages["node_modules/xcode"];
  const project = xcode.project("unused.pbxproj");

  project.hash = { project: { objects: {} } };

  assert.ok(xcodePackage);
  assert.ok(semver.satisfies(xcodePackage.version, ">=4.0.0"));
  assert.equal(xcodePackage.dependencies?.uuid, undefined);
  assert.match(project.generateUuid(), /^[0-9A-F]{24}$/);
});

test("Detox remains loadable with its patched glob 14 dependency", () => {
  const detox = require("detox");

  assert.ok(detox);
});

test("Detox artifact globbing adapts its async and sync APIs to glob 14", async () => {
  const temporaryPath = require("detox/src/artifacts/utils/temporaryPath");
  const basename = `streamer-glob-${process.pid}`;
  const artifactPath = temporaryPath.for.jsonl(basename);
  writeFileSync(artifactPath, "{}\n");

  try {
    assert.ok(temporaryPath.find.jsonl.sync(basename).includes(artifactPath));
    assert.ok(
      (await temporaryPath.find.jsonl.async(basename)).includes(artifactPath),
    );
  } finally {
    rmSync(artifactPath, { force: true });
  }
});

test("glob 14 keeps its promise matching API available to patched consumers", async () => {
  const glob = require("glob");

  assert.equal(typeof glob.glob, "function");
  assert.equal(typeof glob.sync, "function");
  assert.deepEqual(await glob.glob("package.json", { cwd: repoRoot }), [
    "package.json",
  ]);
});

test("glob 14 honors absolute ignores for brace roots, including Windows path mode", async () => {
  const glob = require("glob");
  const parent = mkdtempSync(join(tmpdir(), "streamer-glob-brace-parent-"));

  try {
    for (const rootName of ["plain-root", "cwd-{brace}", "a{7,8}"]) {
      const root = join(parent, rootName);
      mkdirSync(root);
      writeFileSync(join(root, "skip.log"), "excluded\n");
      writeFileSync(join(root, "keep.log"), "included\n");

      for (const windowsPathsNoEscape of [false, true]) {
        const options = {
          cwd: root,
          root,
          ignore: ["/skip.log"],
          windowsPathsNoEscape,
        };
        assert.deepEqual(
          (await glob.glob("/*.log", options)).map((file) => basename(file)),
          ["keep.log"],
        );
        assert.deepEqual(
          glob.sync("/*.log", options).map((file) => basename(file)),
          ["keep.log"],
        );
      }
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("glob remediation adapts legacy consumers to patched glob 14", async () => {
  const { packages } = readLockfile();
  const testExcludeEntry = require.resolve("test-exclude");
  const testExcludeRequire = createRequire(testExcludeEntry);
  const testExclude = testExcludeRequire("test-exclude");
  const legacyGlob = testExcludeRequire("glob");
  const asarEntry = require.resolve("@electron/asar");
  const asarRequire = createRequire(asarEntry);
  const asar = asarRequire("@electron/asar");
  const asarGlob = asarRequire("glob");
  const detoxRequire = createRequire(
    require.resolve("detox/src/artifacts/utils/temporaryPath"),
  );
  const archiverUtilsEntry = require.resolve("archiver-utils");
  const archiverUtilsRequire = createRequire(archiverUtilsEntry);
  const archiverGlob = archiverUtilsRequire("glob");

  assert.equal(typeof testExclude, "function");
  assert.equal(typeof legacyGlob.glob, "function");
  assert.equal(typeof legacyGlob.sync, "function");
  assert.equal(typeof asarGlob.glob, "function");
  assert.equal(typeof archiverGlob.sync, "function");
  const rootGlob = require.resolve("glob");
  assert.equal(testExcludeRequire.resolve("glob"), rootGlob);
  assert.equal(asarRequire.resolve("glob"), rootGlob);
  assert.equal(detoxRequire.resolve("glob"), rootGlob);
  assert.equal(packages["node_modules/glob"].version, "14.0.8");

  const directory = mkdtempSync(resolve(tmpdir(), "streamer-legacy-glob-"));
  const archivePath = `${directory}.asar`;
  writeFileSync(resolve(directory, "sample.js"), "module.exports = true;\n");
  try {
    const exclude = new testExclude({ cwd: directory, extension: [".js"] });
    assert.deepEqual(await exclude.glob(), ["sample.js"]);
    assert.deepEqual(exclude.globSync(), ["sample.js"]);
    await asar.createPackage(directory, archivePath);
    assert.ok(asar.listPackage(archivePath).includes("/sample.js"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(archivePath, { force: true });
  }
});

test("Minimatch 11 keeps the imports used by Expo and Electron tooling", () => {
  const { Minimatch, minimatch } = require("minimatch");
  const { packages } = readLockfile();
  const universalOverride = require("../package.json").overrides[
    "@electron/universal"
  ];

  assert.equal(minimatch("src/index.js", "**/*.js"), true);
  assert.equal(new Minimatch("**/*.js").match("src/index.js"), true);
  assert.ok(require("@expo/fingerprint"));
  assert.equal(
    typeof require("@electron/universal").makeUniversalApp,
    "function",
  );
  assert.equal(universalOverride["minimatch@^9.0.0"], "11.0.10");
  assert.equal(universalOverride.minimatch, undefined);

  for (const parent of [
    "node_modules/@electron/asar",
    "node_modules/dir-compare",
  ]) {
    const spec = packages[parent].dependencies.minimatch;
    const nestedPath = `${parent}/node_modules/minimatch`;
    const resolved = packages[nestedPath] ?? packages["node_modules/minimatch"];
    assert.ok(
      semver.satisfies(resolved.version, spec),
      `${parent} must resolve a Minimatch version compatible with ${spec}`,
    );
  }
});

test("Dependabot-targeted lockfile entries stay on patched compatible versions", () => {
  const { packages } = readLockfile();
  const expected = {
    glob: "14.0.8",
    minimatch: "11.0.10",
    protobufjs: "7.6.6",
    tar: "8.1.3",
    terser: "5.51.4",
  };
  const installed = (name) =>
    Object.entries(packages)
      .filter(
        ([path]) =>
          path === `node_modules/${name}` ||
          path.endsWith(`/node_modules/${name}`),
      )
      .map(([path, info]) => ({ path, version: info.version }));
  const assertExactTopLevelVersion = (name) => {
    assert.equal(packages[`node_modules/${name}`]?.version, expected[name]);
  };
  const assertNoAffected = (name, range) => {
    const entries = installed(name);
    assert.ok(entries.length > 0, `expected ${name} in the lockfile`);
    assert.deepEqual(
      entries.filter(({ version }) => semver.satisfies(version, range)),
      [],
      `${name} must not resolve inside ${range}`,
    );
  };

  for (const name of Object.keys(expected)) assertExactTopLevelVersion(name);
  assertNoAffected("glob", "<=14.0.7");
  assertNoAffected("minimatch", ">=7.0.0 <11.0.10");
  assertNoAffected("protobufjs", "<=7.6.5");
  assertNoAffected("fast-uri", ">=3.0.0 <3.1.9");
  assertNoAffected("stream-json", ">=2.0.0 <=3.6.0");
  assertNoAffected("vite", ">=7.0.0 <7.3.8");
  assertNoAffected("semver", "<5.7.3");
  assertNoAffected("semver", ">=6.0.0 <6.3.2");
  assertNoAffected("semver", ">=7.0.0 <7.8.6");
});

test("security-patched semver preserves range APIs for build consumers", () => {
  const builderRequire = createRequire(require.resolve("app-builder-lib"));
  const electronGetRequire = createRequire(
    builderRequire.resolve("@electron/get"),
  );
  const consumers = [
    [createRequire(require.resolve("tiny-async-pool")), "5.7.3"],
    [createRequire(require.resolve("@babel/core")), "6.3.2"],
    [electronGetRequire, "6.3.2"],
    [builderRequire, "7.8.6"],
    [createRequire(require.resolve("electron-updater")), "7.8.6"],
  ];
  for (const [consumer, version] of consumers) {
    const dependency = consumer("semver");
    assert.equal(consumer("semver/package.json").version, version);
    const range = dependency.validRange("^1.2.3");
    assert.ok(range);
    assert.equal(dependency.satisfies("2.0.0", range), false);
    assert.equal(dependency.satisfies("1.4.0", "^1.2.3"), true);
    assert.equal(dependency.validRange("not a range"), null);
  }
});

test("tar 8 keeps the archive consumers on one supported extraction API", () => {
  const rootTar = require("tar");
  for (const consumer of ["app-builder-lib", "cmake-js", "node-gyp"]) {
    const consumerRequire = createRequire(require.resolve(consumer));
    const consumerTar = consumerRequire("tar");
    assert.equal(consumerTar, rootTar, `${consumer} must resolve the root tar`);
    assert.equal(typeof consumerTar.extract, "function");
  }
});

test("cmake-js 9 verifies archives and cleans staging after download failures", async () => {
  const tar = require("tar");
  const Downloader = require("cmake-js/lib/downloader");
  const sourceDirectory = mkdtempSync(join(tmpdir(), "streamer-cmake-tar-"));
  const outputParent = mkdtempSync(join(tmpdir(), "streamer-cmake-out-"));
  const outputDirectory = join(outputParent, "output");
  mkdirSync(outputDirectory);
  const stagedFile = `${resolve(outputDirectory)}.tgz.${process.pid}.tmp`;
  const archivePath = join(sourceDirectory, "fixture.tgz");
  const payload = "cmake-js tar extraction fixture";
  writeFileSync(join(sourceDirectory, "fixture.txt"), payload);

  try {
    await tar.create(
      { cwd: sourceDirectory, file: archivePath, gzip: true },
      ["fixture.txt"],
    );
    const downloader = new Downloader();
    const checksum = createHash("sha256")
      .update(readFileSync(archivePath))
      .digest("hex");
    downloader.downloadToStream = async (_url, destination, hash) => {
      assert.equal(hash, "sha256");
      const source = createReadStream(archivePath);
      await new Promise((resolvePromise, rejectPromise) => {
        source.once("error", rejectPromise);
        destination.once("error", rejectPromise);
        destination.once("finish", resolvePromise);
        source.pipe(destination);
      });
      return checksum;
    };

    await downloader.downloadTgz("https://example.invalid/fixture.tgz", {
      cwd: outputDirectory,
      hash: "sha256",
      sum: checksum,
    });

    assert.equal(readFileSync(join(outputDirectory, "fixture.txt"), "utf8"), payload);
    assert.equal(existsSync(stagedFile), false);

    const mismatchDirectory = mkdtempSync(
      join(outputParent, "streamer-cmake-mismatch-"),
    );
    try {
      await assert.rejects(
        downloader.downloadTgz("https://example.invalid/fixture.tgz", {
          cwd: mismatchDirectory,
          hash: "sha256",
          sum: "0".repeat(64),
        }),
        /sum of download .* mismatch!/,
      );
      assert.equal(existsSync(join(mismatchDirectory, "fixture.txt")), false);
      assert.equal(
        existsSync(`${resolve(mismatchDirectory)}.tgz.${process.pid}.tmp`),
        false,
      );
    } finally {
      rmSync(mismatchDirectory, { recursive: true, force: true });
    }

    const interruptedError = new Error("cmake-js download interrupted");
    downloader.downloadToStream = async (_url, destination) => {
      const failed = new Promise((_, rejectPromise) => {
        destination.once("error", rejectPromise);
      });
      destination.write(Buffer.from("partial archive"));
      destination.destroy(interruptedError);
      return failed;
    };
    await assert.rejects(
      downloader.downloadTgz("https://example.invalid/interrupted.tgz", {
        cwd: outputDirectory,
      }),
      /cmake-js download interrupted/,
    );
    assert.equal(existsSync(stagedFile), false);
  } finally {
    rmSync(sourceDirectory, { recursive: true, force: true });
    rmSync(outputParent, { recursive: true, force: true });
  }
});

test("node-gyp preserves streamed checksum validation with tar 8", async () => {
  const nodeGypEntry = require.resolve("node-gyp");
  const nodeGypDirectory = dirname(nodeGypEntry);
  const installPath = resolve(nodeGypDirectory, "install.js");
  const downloadPath = resolve(nodeGypDirectory, "download.js");
  const processRelease = require(resolve(nodeGypDirectory, "process-release.js"));
  const packageInfo = JSON.parse(
    readFileSync(resolve(nodeGypDirectory, "../package.json"), "utf8"),
  );
  const fixtureDirectory = mkdtempSync(join(tmpdir(), "streamer-node-gyp-tar-"));
  const archiveRoot = mkdtempSync(join(fixtureDirectory, "headers-root-"));
  const release = processRelease([], { opts: {} }, process.version, process.release);
  const archiveName = basename(release.tarballUrl);
  const archiveDirectoryName = archiveName.replace(/\.tar\.gz$/, "");
  const headersDirectory = join(archiveRoot, archiveDirectoryName, "include");
  const archivePath = join(fixtureDirectory, archiveName);
  const devDirectory = join(fixtureDirectory, "dev");
  const originalInstallModule = require.cache[installPath];
  const originalDownloadModule = require.cache[downloadPath];
  const originalTempDir = process.env.TMPDIR;
  let interruptArchiveStream = false;

  mkdirSync(headersDirectory, { recursive: true });
  writeFileSync(join(headersDirectory, "node.h"), "node-gyp tar fixture");

  process.env.TMPDIR = fixtureDirectory;
  try {
    await require("tar").create(
      { cwd: archiveRoot, file: archivePath, gzip: true },
      [archiveDirectoryName],
    );
    const checksum = createHash("sha256")
      .update(readFileSync(archivePath))
      .digest("hex");
    let advertisedChecksum = checksum;
    const download = async (_gyp, url) => {
      if (url === release.shasumsUrl) {
        return {
          status: 200,
          text: async () => `${advertisedChecksum}  ${archiveName}\n`,
        };
      }
      assert.equal(url, release.tarballUrl);
      if (interruptArchiveStream) {
        const body = new Readable({
          read() {
            this.push(Buffer.from("partial archive"));
            this.destroy(new Error("node-gyp archive stream interrupted"));
          },
        });
        return { status: 200, body };
      }
      return { status: 200, body: createReadStream(archivePath) };
    };

    require.cache[downloadPath] = {
      id: downloadPath,
      filename: downloadPath,
      loaded: true,
      exports: { download },
    };
    delete require.cache[installPath];
    const install = require(installPath);
    await install(
      {
        opts: {},
        devDir: devDirectory,
        package: packageInfo,
        version: packageInfo.version,
        commands: { remove: async () => {} },
        todo: [],
      },
      [],
    );

    const installedHeader = join(devDirectory, release.versionDir, "include", "node.h");
    const installedVersion = join(devDirectory, release.versionDir, "installVersion");
    assert.equal(readFileSync(installedHeader, "utf8"), "node-gyp tar fixture");
    assert.equal(
      readFileSync(installedVersion, "utf8"),
      `${packageInfo.installVersion}\n`,
    );
    assert.deepEqual(
      readdirSync(fixtureDirectory).filter((entry) =>
        entry.startsWith("node-gyp-tmp-"),
      ),
      [],
    );

    const invalidDevDirectory = join(fixtureDirectory, "invalid-dev");
    advertisedChecksum = "0".repeat(64);
    await assert.rejects(
      install(
        {
          opts: {},
          devDir: invalidDevDirectory,
          package: packageInfo,
          version: packageInfo.version,
          commands: { remove: async () => {} },
          todo: [],
        },
        [],
      ),
      /not match remote/,
    );
    assert.equal(
      existsSync(
        join(invalidDevDirectory, release.versionDir, "include", "node.h"),
      ),
      false,
    );
    assert.deepEqual(
      readdirSync(fixtureDirectory).filter((entry) =>
        entry.startsWith("node-gyp-tmp-"),
      ),
      [],
    );

    const interruptedDevDirectory = join(fixtureDirectory, "interrupted-dev");
    interruptArchiveStream = true;
    await assert.rejects(
      install(
        {
          opts: {},
          devDir: interruptedDevDirectory,
          package: packageInfo,
          version: packageInfo.version,
          commands: { remove: async () => {} },
          todo: [],
        },
        [],
      ),
      /node-gyp archive stream interrupted/,
    );
    assert.equal(
      existsSync(
        join(interruptedDevDirectory, release.versionDir, "include", "node.h"),
      ),
      false,
    );
    assert.deepEqual(
      readdirSync(fixtureDirectory).filter((entry) =>
        entry.startsWith("node-gyp-tmp-"),
      ),
      [],
    );
  } finally {
    if (originalTempDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTempDir;
    if (originalInstallModule) require.cache[installPath] = originalInstallModule;
    else delete require.cache[installPath];
    if (originalDownloadModule) require.cache[downloadPath] = originalDownloadModule;
    else delete require.cache[downloadPath];
    rmSync(fixtureDirectory, { recursive: true, force: true });
  }
});

test("the stream-json override only serves migrated Detox and Bunyamin consumers", () => {
  const { packages } = readLockfile();
  const consumers = Object.entries(packages)
    .filter(([, info]) => info.dependencies?.["stream-json"])
    .map(([path]) => path)
    .sort();
  assert.deepEqual(consumers, ["node_modules/bunyamin", "node_modules/detox"]);
  assert.equal(packages["node_modules/stream-json"].version, "3.7.0");
});

test("Detox JSONL parsing preserves records across input chunks", async () => {
  const Parser = require("detox/src/logger/utils/streams/DetoxJSONLParser");
  const { readable, writable } = new Parser({ debug() {} }).createTransformer();
  writable.write('{"message":"fir');
  writable.end('st"}\n{"message":"second"}\n');
  const records = [];
  for await (const record of readable) records.push(record);
  assert.deepEqual(records, [
    { key: 0, value: { message: "first" } },
    { key: 1, value: { message: "second" } },
  ]);
});

test(
  "Detox reports malformed JSONL and closes its readable stream",
  { timeout: 2000 },
  async () => {
    const Parser = require("detox/src/logger/utils/streams/DetoxJSONLParser");
    const errors = [];
    const { readable, writable } = new Parser({
      debug({ err }) {
        errors.push(err);
      },
    }).createTransformer();
    writable.end('{"message":"before error"}\nnot-json');
    const records = [];
    for await (const record of readable) records.push(record);
    assert.deepEqual(records, [{ key: 0, value: { message: "before error" } }]);
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof SyntaxError);
  },
);

test("Bunyamin CommonJS and ESM trace merging preserves array records", async () => {
  const directory = mkdtempSync(resolve(tmpdir(), "streamer-log-parser-"));
  const filePath = resolve(directory, "logs.json");
  writeFileSync(filePath, '[{"message":"first"},{"message":"second"}]');
  try {
    for (const module of [require("bunyamin"), await import("bunyamin")]) {
      const records = [];
      for await (const record of module.uniteTraceEvents([filePath]))
        records.push(record);
      assert.deepEqual(records, [{ message: "first" }, { message: "second" }]);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("React Native and Expo resolve their supported Metro toolchains without image-size", () => {
  const lockfile = readLockfile();
  const reactNative = lockfile.packages["node_modules/react-native"];
  const metroConfig =
    lockfile.packages["node_modules/@react-native/metro-config"];
  const metro = lockfile.packages["node_modules/metro"];
  const metroConfigPackage = lockfile.packages["node_modules/metro-config"];
  const expoMetro = lockfile.packages["node_modules/@expo/metro"];
  const expoMetroConfig = lockfile.packages["node_modules/@expo/metro-config"];
  const metroNodes = Object.entries(lockfile.packages).filter(
    ([path]) =>
      path === "node_modules/metro" || path.endsWith("/node_modules/metro"),
  );
  const imageSizeNodes = Object.keys(lockfile.packages).filter(
    (path) =>
      path === "node_modules/image-size" ||
      path.endsWith("/node_modules/image-size"),
  );

  assert.ok(reactNative);
  assert.ok(metroConfig);
  assert.ok(metro);
  assert.ok(metroConfigPackage);
  assert.ok(expoMetro);
  assert.ok(expoMetroConfig);
  const reactNativeLine = `~${semver.major(reactNative.version)}.${semver.minor(reactNative.version)}.0`;
  assert.ok(semver.satisfies(metroConfig.version, reactNativeLine));
  assert.ok(
    semver.satisfies(
      metroConfigPackage.version,
      metroConfig.dependencies["metro-config"],
    ),
  );
  assert.ok(
    semver.satisfies(metro.version, reactNative.dependencies["metro-runtime"]),
  );
  assert.ok(
    semver.satisfies(
      expoMetro.version,
      expoMetroConfig.dependencies["@expo/metro"],
    ),
  );
  assert.equal(expoMetro.dependencies["metro-runtime"], expoMetro.dependencies.metro);
  assert.ok(metroNodes.length > 0);
  // Expo's supported config can ship Metro 0.88 alongside React Native's
  // Metro 0.87. Keep both dependency edges explicit and reject any third line.
  assert.deepEqual(
    [...new Set(metroNodes.map(([, info]) => info.version))].sort(),
    [...new Set([metro.version, expoMetro.dependencies.metro])].sort(),
  );
  assert.deepEqual(imageSizeNodes, []);
});

test("Expo SDK58 mobile dependencies match the bundled native module matrix", () => {
  const lockfile = readLockfile();
  const expo = lockfile.packages["node_modules/expo"];
  const expoModulesCore = lockfile.packages["node_modules/expo-modules-core"];
  const reanimated = lockfile.packages["node_modules/react-native-reanimated"];
  const worklets = lockfile.packages["node_modules/react-native-worklets"];
  const gestureHandler =
    lockfile.packages["node_modules/react-native-gesture-handler"];
  const rootManifest = JSON.parse(
    readFileSync(resolve(repoRoot, "package.json"), "utf8"),
  );
  const mobileManifest = JSON.parse(
    readFileSync(resolve(repoRoot, "apps/mobile/package.json"), "utf8"),
  );
  const bundledModules = JSON.parse(
    readFileSync(
      resolve(repoRoot, "node_modules/expo/bundledNativeModules.json"),
      "utf8",
    ),
  );
  const expectedExclusions = [
    "@react-native-async-storage/async-storage",
    "@sentry/react-native",
    "@shopify/flash-list",
  ];
  const exclusions = mobileManifest.expo?.install?.exclude ?? [];
  const mobilePackage = lockfile.packages["apps/mobile"];
  const rootReactNative = lockfile.packages["node_modules/react-native"];
  const mobileRenderer =
    lockfile.packages["apps/mobile/node_modules/test-renderer"];

  assert.ok(expo);
  assert.ok(rootManifest.devDependencies);
  assert.ok(mobileManifest.dependencies);
  assert.ok(rootReactNative);
  assert.ok(mobilePackage);
  assert.equal(
    mobilePackage.devDependencies["test-renderer"],
    mobileManifest.devDependencies["test-renderer"],
  );
  assert.deepEqual([...exclusions].sort(), expectedExclusions);
  assert.ok(semver.satisfies(expo.version, rootManifest.devDependencies.expo));
  assert.ok(semver.satisfies(expo.version, mobileManifest.dependencies.expo));
  for (const name of ["expo-constants", "expo-router"]) {
    const sdkRange = bundledModules[name];
    const declaredRange = rootManifest.devDependencies[name];
    const resolved = lockfile.packages[`node_modules/${name}`];
    assert.ok(semver.subset(declaredRange, sdkRange));
    assert.ok(resolved);
    assert.ok(semver.satisfies(resolved.version, sdkRange));
  }
  assert.equal(
    rootManifest.devDependencies["react-native"],
    mobileManifest.dependencies["react-native"],
  );
  assert.ok(
    semver.satisfies(
      rootReactNative.version,
      mobileManifest.dependencies["react-native"],
    ),
  );
  const reactNativeLine = `~${semver.major(rootReactNative.version)}.${semver.minor(rootReactNative.version)}.0`;
  for (const name of [
    "@react-native/jest-preset",
    "@react-native/metro-config",
  ]) {
    const resolved = lockfile.packages[`node_modules/${name}`];
    assert.ok(resolved);
    assert.ok(semver.satisfies(resolved.version, reactNativeLine));
  }

  for (const [name, sdkRange] of Object.entries(bundledModules)) {
    if (exclusions.includes(name)) continue;
    const dependencyRange =
      mobileManifest.dependencies[name] ??
      mobileManifest.devDependencies?.[name];
    if (!dependencyRange) continue;
    assert.ok(
      semver.subset(dependencyRange, sdkRange),
      `${name} range ${dependencyRange} must stay within SDK 58's ${sdkRange} range`,
    );
    const resolved =
      lockfile.packages[`apps/mobile/node_modules/${name}`] ??
      lockfile.packages[`node_modules/${name}`];
    assert.ok(
      resolved,
      `${name} must be present in the mobile dependency graph`,
    );
    assert.ok(
      semver.satisfies(resolved.version, sdkRange),
      `${name}@${resolved.version} must satisfy SDK 58's ${sdkRange} range`,
    );
  }

  for (const name of [
    "react",
    "react-dom",
    "react-native-gesture-handler",
    "react-native-reanimated",
    "react-native-safe-area-context",
    "react-native-screens",
    "react-native-worklets",
  ]) {
    const override = rootManifest.overrides[name];
    const spec = mobileManifest.dependencies[name];
    const resolved =
      lockfile.packages[`apps/mobile/node_modules/${name}`] ??
      lockfile.packages[`node_modules/${name}`];
    assert.ok(override, `${name} must retain its reviewed root override`);
    assert.ok(
      resolved,
      `${name} must be present in the mobile dependency graph`,
    );
    assert.ok(semver.satisfies(resolved.version, override));
    assert.ok(semver.satisfies(resolved.version, spec));
    assert.ok(semver.satisfies(resolved.version, bundledModules[name]));
  }

  assert.equal(mobilePackage.devDependencies.jest, "~30.5.2");
  assert.equal(mobilePackage.devDependencies["@types/jest"], "~30.0.0");
  assert.equal(lockfile.packages["node_modules/jest"].version, "30.5.2");
  assert.equal(lockfile.packages["node_modules/@types/jest"].version, "30.0.0");
  assert.ok(
    semver.satisfies(
      lockfile.packages["node_modules/jest-expo"].version,
      bundledModules["jest-expo"],
    ),
  );
  assert.equal(
    mobileRenderer.version,
    mobileManifest.devDependencies["test-renderer"],
  );
  assert.ok(
    semver.satisfies(
      expoModulesCore.version,
      expo.dependencies["expo-modules-core"],
    ),
  );
  assert.equal(
    expoModulesCore.peerDependencies["react-native-worklets"],
    ">=0.13.0",
  );
  assert.match(
    reanimated.peerDependencies["react-native-worklets"],
    /0\.13\.x/,
  );
  assert.ok(
    semver.satisfies(
      worklets.version,
      expoModulesCore.peerDependencies["react-native-worklets"],
    ),
  );
  assert.ok(
    semver.satisfies(
      worklets.version,
      reanimated.peerDependencies["react-native-worklets"],
    ),
  );
  assert.ok(
    semver.satisfies(
      gestureHandler.version,
      bundledModules["react-native-gesture-handler"],
    ),
  );
});

test("Expo Video exposes native seekable and buffered ranges", () => {
  const lockfile = readLockfile();
  const expoVideo = lockfile.packages["node_modules/expo-video"];
  assert.ok(expoVideo);

  const nativeContracts = [
    [
      "android/src/main/java/expo/modules/video/VideoModule.kt",
      /Property\("seekableTimeRanges"\)/,
      /Property\("bufferedRanges"\)/,
    ],
    [
      "android/src/main/java/expo/modules/video/player/VideoPlayer.kt",
      /val seekableTimeRanges:/,
      /val bufferedRanges:/,
    ],
    [
      "ios/VideoModule.swift",
      /Property\("seekableTimeRanges"\)/,
      /Property\("bufferedRanges"\)/,
    ],
    [
      "ios/VideoPlayer.swift",
      /var seekableTimeRanges:/,
      /var bufferedTimeRanges:/,
    ],
  ];

  for (const [relativePath, ...patterns] of nativeContracts) {
    const source = readFileSync(
      resolve(repoRoot, "node_modules/expo-video", relativePath),
      "utf8",
    );
    for (const pattern of patterns) {
      assert.match(source, pattern, `${relativePath} must expose native ranges`);
    }
  }
});

test("Expo Updates preserves Dev Client package loading in Android tests", () => {
  const lockfile = readLockfile();
  const expoUpdates = lockfile.packages["node_modules/expo-updates"];
  assert.ok(expoUpdates);
  assert.equal(expoUpdates.version, "58.0.23");

  const source = readFileSync(
    resolve(
      repoRoot,
      "node_modules/expo-updates/android/src/main/java/expo/modules/updates/UpdatesPackage.kt",
    ),
    "utf8",
  );
  assert.match(
    source,
    /if \(isRunningAndroidTest\(\) && !BuildConfig\.USE_DEV_CLIENT\)/,
  );
});

test("NativeWind resolves a Tailwind 3-compatible mobile toolchain", () => {
  const lockfile = readLockfile();
  const mobilePackage = lockfile.packages["apps/mobile"];
  const tailwindPackage = lockfile.packages["node_modules/tailwindcss"];
  const cssInteropPackage =
    lockfile.packages["node_modules/react-native-css-interop"];

  assert.equal(mobilePackage.dependencies.tailwindcss, "3.4.19");
  assert.equal(lockfile.packages[""].devDependencies.tailwindcss, "3.4.19");
  assert.equal(tailwindPackage.version.split(".")[0], "3");
  assert.equal(cssInteropPackage.peerDependencies.tailwindcss, "~3");
});

test("Hono WebSocket tooling resolves a compatible Node server peer", () => {
  const lockfile = readLockfile();
  const rootPackage = lockfile.packages[""];
  const serverPackage = lockfile.packages["server"];
  const websocketPackage =
    lockfile.packages["server/node_modules/@hono/node-ws"] ??
    lockfile.packages["node_modules/@hono/node-ws"];
  const serverNodeServer =
    lockfile.packages["server/node_modules/@hono/node-server"] ??
    lockfile.packages["node_modules/@hono/node-server"];
  const serverNodeServerRange = serverPackage.dependencies["@hono/node-server"];
  const websocketNodeServerRange =
    websocketPackage?.peerDependencies?.["@hono/node-server"];

  assert.equal(rootPackage.peerDependencies?.["@hono/node-server"], undefined);
  assert.ok(websocketPackage);
  assert.ok(serverNodeServer);
  assert.ok(websocketNodeServerRange);
  assert.equal(semver.major(serverNodeServer.version), 2);
  assert(semver.satisfies(serverNodeServer.version, serverNodeServerRange));
  assert(semver.satisfies(serverNodeServer.version, websocketNodeServerRange));
});

test("unused native adapters resolve without vulnerable parser packages", () => {
  const lockfile = readLockfile();
  const browserAdapter = lockfile.packages["node_modules/@vibrant/image-node"];
  const trackerRequire = createRequire(
    import.meta.resolve("bittorrent-tracker"),
  );
  const ipAdapter = trackerRequire("ip/package.json");
  const ipNodes = Object.entries(lockfile.packages).filter(
    ([path]) => path === "node_modules/ip" || path.endsWith("/node_modules/ip"),
  );
  const unresolvedIpNodes = ipNodes.filter(
    ([, packageInfo]) => (packageInfo.name ?? "ip") === "ip",
  );
  const fileTypeNodes = Object.keys(lockfile.packages).filter(
    (path) =>
      path === "node_modules/file-type" ||
      path.endsWith("/node_modules/file-type"),
  );

  assert.equal(browserAdapter.name, "@vibrant/image-browser");
  assert.equal(browserAdapter.version, "4.0.4");
  assert.deepEqual(fileTypeNodes, []);
  assert.deepEqual(unresolvedIpNodes, []);
  assert.ok(ipNodes.length > 0);
  assert.ok(
    ipNodes.every(
      ([, packageInfo]) =>
        packageInfo.name === "ip-address" && packageInfo.version === "10.7.3",
    ),
  );
  assert.equal(ipAdapter.name, "ip-address");
  assert.equal(ipAdapter.version, "10.7.3");
});

test("registry lock entries retain immutable tarball and integrity pins", () => {
  const lockfile = readLockfile();
  const unpinned = Object.entries(lockfile.packages)
    .filter(
      ([path, packageInfo]) =>
        path.includes("node_modules/") &&
        packageInfo?.version &&
        !packageInfo.link &&
        (!packageInfo.resolved || !packageInfo.integrity),
    )
    .map(([path, packageInfo]) => `${path}@${packageInfo.version}`);

  assert.deepEqual(unpinned, []);
});
