"use strict";

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
const escapeWindowsCommand = (value) => String(value).replace(CMD_META, "^$1");
const escapeWindowsArgument = (value, doubleEscapeMetaCharacters = false) => {
  let escaped = String(value);
  escaped = escaped.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  escaped = escaped.replace(/(?=(\\+?)?)\1$/, "$1$1");
  escaped = `"${escaped}"`.replace(CMD_META, "^$1");
  return doubleEscapeMetaCharacters ? escaped.replace(CMD_META, "^$1") : escaped;
};

const usesWindowsCommandShell = (command, platform = process.platform) =>
  platform === "win32" && /\.(cmd|bat)$/i.test(command);

function prepareServerSpawn(command, args, options, platform = process.platform) {
  if (!usesWindowsCommandShell(command, platform)) return { command, args, options };
  const normalized = require("node:path").win32.normalize(command);
  const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.(cmd|bat)$/i.test(normalized);
  const shellCommand = [
    escapeWindowsCommand(normalized),
    ...args.map((argument) => escapeWindowsArgument(argument, doubleEscape)),
  ].join(" ");
  return {
    command: process.env.ComSpec || process.env.COMSPEC || "cmd.exe",
    args: ["/d", "/s", "/c", `"${shellCommand}"`],
    options: { ...options, windowsVerbatimArguments: true },
  };
}

function spawnServer(processes, { command, args = [], transport, execArgv }, options) {
  if (transport === "ipc") {
    return processes.fork(command, args, {
      ...options,
      ...(execArgv === undefined ? {} : { execArgv: [...execArgv] }),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
  }
  const prepared = prepareServerSpawn(
    command,
    args,
    transport === "socket" ? options : { ...options, stdio: ["pipe", "pipe", "pipe"] },
  );
  return processes.spawn(prepared.command, prepared.args, prepared.options);
}

module.exports = { prepareServerSpawn, usesWindowsCommandShell, spawnServer };
