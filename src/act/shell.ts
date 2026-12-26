/**
 * Text that is plainly a command which does damage once a shell runs it. The
 * gate asks before typing it anywhere: a terminal does not always say that it
 * is one. It is a net for the plain spellings, not a shell parser.
 *
 * Portions derived from Skyfall (MIT, Copyright (c) 2026 Kamil Pyć),
 * https://github.com/PycKamil/skyfall at commit
 * 04da3e61e0dccfdb36538f21469e06a00a274afe:
 * swift/Sources/SkyfallCore/Core/ShellAccess.swift, rewritten in TypeScript,
 * with sudo only where a command begins and PowerShell's downloads added. See
 * THIRD_PARTY_NOTICES.md. The Rust engine has the same in safety/shell.rs.
 */

/** Where a command begins, and what may stand in front of it. */
const SUDO =
  /(?:^|[\n;|&({`]|-c ["']|[\n;] ?(?:then|do|else) |xargs (?:-\S+ )*) ?(?:(?:env|command|exec|nohup|time|[a-z_][a-z0-9_]*=\S*) )*(?:[^\s;|&()]*\/)?sudo ([^\s,.?!]+)/gu;
/** "Sudo is ..." is a sentence. */
const PROSE = new Set([
  "is", "was", "means", "meaning", "vs", "and", "or", "in", "on", "for", "without", "with", "to", "password", "access",
  "permission", "permissions", "rights", "commands", "tutorial",
]);
const MKFS = /(?:^|[^\w-])mkfs(?:\.\w+)? +[-/$"'~]/u;
const DD = /(?:^|[^\w-])dd (?:[a-z]+=\S* )*(?:if|of)=/u;
const SHELL_FUNCTION = /([^\s(){};|&]{1,64}) ?\( ?\) ?\{([^}]{0,200})\}/gu;
/** What runs a program it is given on its input. */
const INTERPRETERS = [
  "sh", "bash", "zsh", "dash", "ksh", "fish", "python", "python3", "perl", "ruby", "node", "osascript", "iex",
  "invoke-expression", "pwsh", "powershell",
];
const DOWNLOADS = ["curl", "wget", "iwr", "irm", "invoke-webrequest", "invoke-restmethod"];
/** `bash <(curl …)`, `sh -c "$(curl …)"`, `eval "$(wget …)"`, `iex (irm …)`. */
const RUNS_INSIDE = new RegExp(
  `(?:^|[\\s;|&(/])(?:(?:${INTERPRETERS.join("|")}|eval|source|\\.) [^\\n;|]{0,200}(?:<\\(|\\$\\(|\`)|(?:iex|invoke-expression) ?\\() ?(?:\\S*/)?(?:${DOWNLOADS.join("|")})(?:$|[^\\w-])`,
  "u",
);
const BEFORE_A_COMMAND = new Set(["env", "command", "exec", "nohup", "sudo"]);

/** "rm" for `/bin/rm`, `\rm` and `"rm`. */
function commandName(word: string): string {
  return word.split(/[/\\"']/u).filter(Boolean).pop() ?? "";
}

/** `rm` with both flags, however they are written: `-r -f`, `-Rfv`,
 *  `--recursive --force`, before or after the path. */
function forcesRemoval(shell: string): boolean {
  return shell.split(/[;|&\n()`]/u).some((command) => {
    const words = command.split(" ").filter(Boolean);
    const rm = words.findIndex((w) => ["rm", "remove-item"].includes(commandName(w)));
    if (rm < 0) return false;
    // After `--` everything is a path.
    const rest = words.slice(rm + 1);
    const end = rest.indexOf("--");
    const flags = (end < 0 ? rest : rest.slice(0, end)).filter((w) => w.startsWith("-"));
    const has = (letter: string, long: string) => flags.some((f) => f === long || (!f.startsWith("--") && f.includes(letter)));
    return has("r", "--recursive") && has("f", "--force");
  });
}

/** `:(){ :|:& };:` under any name. */
function isForkBomb(shell: string): boolean {
  return [...shell.matchAll(SHELL_FUNCTION)].some(([, name, body]) => body.replace(/\s/gu, "").includes(`${name}|${name}`));
}

/** A download that is run without being looked at. */
function runsDownload(shell: string): boolean {
  if (RUNS_INSIDE.test(shell)) return true;
  // A pipe at the end of a line goes on in the next one.
  const joined = shell.replace(/\| ?\n\s*/gu, "| ").replace(/\|\||&&/gu, "\n");
  return joined.split(/[\n;]/u).some((line) => {
    const parts = line.split("|");
    const from = parts.findIndex((part) => part.split(" ").some((w) => DOWNLOADS.includes(commandName(w))));
    if (from < 0) return false;
    return parts.slice(from + 1).some((part) => {
      // "|& bash", "| env X=1 bash", "| /bin/bash"
      const first = part.split(/[ &)"'`]/u).filter(Boolean).find((w) => !BEFORE_A_COMMAND.has(w) && !w.includes("="));
      return first !== undefined && INTERPRETERS.includes(commandName(first));
    });
  });
}

export function isDangerousCommand(text: string): boolean {
  // One spelling: a continued line is one line, and any run of blanks is one.
  const shell = text.toLowerCase().replace(/\r\n?/gu, "\n").replace(/\\\n/gu, " ").replace(/[^\S\n]+/gu, " ");
  return (
    [...shell.matchAll(SUDO)].some(([, next]) => !PROSE.has(next)) ||
    MKFS.test(shell) ||
    DD.test(shell) ||
    isForkBomb(shell) ||
    forcesRemoval(shell) ||
    runsDownload(shell)
  );
}
