const { mock } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const inspectFileOperationPaths = async (paths) =>
  Object.freeze(
    paths.map((filePath) => {
      let status = "missing";
      try {
        status = fs.lstatSync(filePath).isDirectory() ? "directory" : "file";
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      }
      return Object.freeze({ path: filePath, status });
    }),
  );

const renameFixturePath = async (source, target, isDirectory) => {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(source, target);
      return;
    } catch (error) {
      // Windows can briefly deny a directory rename while a watcher or scanner
      // inspects it. The fixture still requires the real rename to succeed.
      if (process.platform !== "win32" || !isDirectory || error.code !== "EPERM" || attempt === 5)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
};

const installFileOperationsExecutor = (manager) => {
  const executor = {
    plans: [],
    inspect: inspectFileOperationPaths,
    prepare: mock.fn(async (operations) => {
      const virtual = new Map();
      const keyFor = (filePath) =>
        process.platform === "win32"
          ? path.resolve(filePath).toLowerCase()
          : path.resolve(filePath);
      const exists = (filePath) => {
        const key = keyFor(filePath);
        return virtual.has(key) ? virtual.get(key) : fs.existsSync(filePath);
      };
      const setExists = (filePath, value) => virtual.set(keyFor(filePath), value);
      const descriptions = operations.map((operation) => {
        if (operation.kind === "create") {
          const skip =
            exists(operation.path) &&
            !operation.options?.overwrite &&
            operation.options?.ignoreIfExists;
          if (!skip) setExists(operation.path, true);
          return Object.freeze({ status: skip ? "skip" : "apply" });
        }
        if (operation.kind === "rename") {
          const skip =
            exists(operation.newPath) &&
            !operation.options?.overwrite &&
            operation.options?.ignoreIfExists;
          if (!skip) {
            setExists(operation.oldPath, false);
            setExists(operation.newPath, true);
          }
          return Object.freeze({ status: skip ? "skip" : "apply" });
        }
        const skip = !exists(operation.path) && operation.options?.ignoreIfNotExists;
        if (!skip) setExists(operation.path, false);
        return Object.freeze({ status: skip ? "skip" : "apply" });
      });
      let index = 0;
      const executeNext = mock.fn(async () => {
        const operationIndex = index++;
        const operation = operations[operationIndex];
        if (descriptions[operationIndex].status === "skip") {
          return { status: "skipped", effects: [] };
        }
        if (operation.kind === "create") {
          if (fs.existsSync(operation.path) && !operation.options?.overwrite) {
            if (operation.options?.ignoreIfExists) return { status: "skipped", effects: [] };
            return { status: "failed", reason: "target exists", effects: [] };
          }
          fs.mkdirSync(path.dirname(operation.path), { recursive: true });
          fs.writeFileSync(operation.path, "");
          return {
            status: "applied",
            effects: [{ kind: "create", path: operation.path, isDirectory: false }],
          };
        }
        if (operation.kind === "rename") {
          if (fs.existsSync(operation.newPath)) {
            if (!operation.options?.overwrite) {
              if (operation.options?.ignoreIfExists) return { status: "skipped", effects: [] };
              return { status: "failed", reason: "target exists", effects: [] };
            }
            fs.rmSync(operation.newPath, { recursive: true, force: true });
          }
          const isDirectory = fs.statSync(operation.oldPath).isDirectory();
          await renameFixturePath(operation.oldPath, operation.newPath, isDirectory);
          return {
            status: "applied",
            effects: [
              {
                kind: "rename",
                oldPath: operation.oldPath,
                newPath: operation.newPath,
                isDirectory,
              },
            ],
          };
        }
        if (operation.kind === "delete") {
          if (!fs.existsSync(operation.path)) {
            if (operation.options?.ignoreIfNotExists) return { status: "skipped", effects: [] };
            return { status: "failed", reason: "target is missing", effects: [] };
          }
          const isDirectory = fs.statSync(operation.path).isDirectory();
          if (isDirectory && !operation.options?.recursive) fs.rmdirSync(operation.path);
          else fs.rmSync(operation.path, { recursive: true, force: false });
          return {
            status: "applied",
            effects: [{ kind: "delete", path: operation.path, isDirectory }],
          };
        }
        return { status: "failed", reason: "unknown operation", effects: [] };
      });
      const plan = {
        describe: () => Object.freeze(descriptions),
        executeNext,
        dispose: mock.fn(),
      };
      executor.plans.push(plan);
      return { status: "ready", plan };
    }),
  };
  manager.setFileOperationsExecutor(executor);
  return executor;
};

function installFilePlan(manager, plan) {
  manager.setFileOperationsExecutor({
    inspect: inspectFileOperationPaths,
    prepare: async () => ({ status: "ready", plan }),
  });
}

module.exports = { installFileOperationsExecutor, installFilePlan };
