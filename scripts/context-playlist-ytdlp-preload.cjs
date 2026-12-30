const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");

const originalSpawn = childProcess.spawn;

childProcess.spawn = function (command, args, options) {
  if (
    process.platform === "win32" &&
    typeof command === "string" &&
    /(?:^|[\\/])yt-dlp\.exe$/i.test(command)
  ) {
    const mock = process.env.CLIPY_YTDLP_MOCK;

    if (mock) {
      return originalSpawn(process.execPath, [mock, ...(args ?? [])], options);
    }
  }

  return originalSpawn.call(this, command, args, options);
};

syncBuiltinESMExports();
