// The files a command writes by its options, past its redirections (guard.ts): `cp`, `mv`, `curl -o`, `tar -x`,
// `patch`, `openssl -out` and the rest, each read as its own options say.
import * as path from 'path';
import { flagSet, optionValues, parseOptions, plainWords } from './shell';
import { awkWrites, sedEffects, sedReadings } from './guard-text';
import { FROM_SERVER } from './guard-paths';

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'hush', 'mksh', 'yash', 'posh', 'csh', 'tcsh']);

/** Options that take a value, of the commands that copy, move or link files. */
const COPY_VALUED: Record<string, string[]> = {
  cp: ['-t', '--target-directory', '-S', '--suffix'],
  mv: ['-t', '--target-directory', '-S', '--suffix'],
  ln: ['-t', '--target-directory', '-S', '--suffix'],
  install: ['-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group', '--strip-program'],
  rsync: ['-e', '--rsh', '--exclude', '--include', '--filter', '-f', '--files-from', '--exclude-from', '--include-from', '--chmod', '--chown', '--log-file', '--backup-dir', '-T', '--temp-dir', '--partial-dir', '--compare-dest', '--copy-dest', '--link-dest', '--suffix', '--rsync-path', '--password-file', '--port', '--bwlimit', '--timeout', '--max-size', '--min-size', '-B', '--block-size', '--out-format', '-M', '--remote-option'],
};

/** The folder of `-t DIR`, `-tDIR`, `-rt DIR`, `--target-directory=DIR`: where cp, mv, ln or install put what they are given. */
function targetDirectory(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') return undefined;
    if (a === '--target-directory') return args[i + 1];
    if (a.startsWith('--target-directory=')) return a.slice('--target-directory='.length);
    // In a cluster of short options `t` takes the rest of it, or the next word.
    const t = a.match(/^-[A-Za-z]*?t(.*)$/s);
    if (t) return t[1] || args[i + 1];
  }
  return undefined;
}

/**
 * What cp, mv, ln, install, rsync or ditto write: the destination, and in it each source's name, as a destination
 * that is a folder takes it (`cp -r /tmp/e/.claude .` writes ./.claude), or the folder of `-t`.
 */
function copied(cmd: string, args: string[]): string[] {
  const words = plainWords(args, COPY_VALUED[cmd] ?? []);
  const into = cmd === 'rsync' || cmd === 'ditto' ? undefined : targetDirectory(args);
  // `ln -s ../x` makes ./x.
  if (into === undefined && words.length === 1 && cmd === 'ln') return [path.basename(words[0]!)];
  const dest = into ?? words[words.length - 1];
  if (dest === undefined) return [];
  const sources = into === undefined ? words.slice(0, -1) : words;
  return [dest, ...sources.map((s) => path.join(dest, path.basename(s.replace(/\/+$/, '')) || '.'))];
}

/** The name a download takes from its address: the last part of its path (`https://x/a/pre-commit?y` → pre-commit). */
const urlName = (url: string): string => path.basename(url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/[?#].*$/s, ''));

const CURL_LONG = ['--output', '--output-dir', '--dump-header', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--etag-save', '--libcurl', '--hsts', '--alt-svc', '--config', '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--form', '--user', '--user-agent', '--referer', '--request', '--proxy', '--max-time', '--connect-timeout', '--retry', '--cookie', '--cacert', '--cert', '--key', '--upload-file', '--write-out', '--range', '--resolve', '--url'];
const WGET_LONG = ['--output-document', '--output-file', '--append-output', '--directory-prefix', '--execute', '--input-file', '--tries', '--timeout', '--wait', '--user-agent', '--header', '--post-data', '--post-file', '--body-data', '--method', '--user', '--password', '--level', '--accept', '--reject', '--domains', '--include-directories', '--exclude-directories', '--base', '--config', '--save-cookies', '--load-cookies', '--rejected-log', '--warc-file', '--quota', '--limit-rate', '--cut-dirs'];
const TAR_LONG = ['--file', '--directory', '--files-from', '--exclude-from', '--blocking-factor', '--format', '--starting-file', '--newer', '--label', '--listed-incremental', '--info-script', '--new-volume-script', '--use-compress-program', '--to-command', '--exclude', '--transform', '--xform', '--owner', '--group', '--mode', '--mtime', '--checkpoint-action', '--index-file', '--rsh-command', '--rmt-command', '--suffix', '--strip-components', '--record-size', '--tape-length', '--volno-file', '--warning', '--sort'];
const PATCH_LONG = ['--prefix', '--directory', '--ifdef', '--fuzz', '--input', '--output', '--strip', '--reject-file', '--version-control', '--basename-prefix', '--suffix', '--get', '--quoting-style', '--read-only'];

/** The files curl writes: -o (in --output-dir), the name -O takes from the address, headers, cookies, traces. */
function curlWrites(args: string[]): string[] {
  const p = parseOptions({ args, short: 'AbcCdDeEFHKmoPQrtTuUwxXyYz', long: CURL_LONG });
  const [outDir] = p.values('--output-dir');
  const inDir = (f: string): string => (outDir !== undefined && !/^[/~$]/.test(f) ? path.join(outDir, f) : f);
  const files = p.values('-o', '--output').filter((f) => f !== '-').map(inDir);
  if (['-O', '--remote-name', '--remote-name-all'].some((f) => p.flags.has(f))) {
    const fromServer = p.flags.has('-J') || p.flags.has('--remote-header-name');
    files.push(...[...p.plain, ...p.values('--url')].map((u) => (fromServer ? FROM_SERVER : urlName(u))).filter(Boolean).map(inDir));
  }
  return [...files, ...p.values('-D', '--dump-header', '-c', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--etag-save', '--libcurl', '--hsts', '--alt-svc').filter((f) => f !== '-')];
}

/** The files wget writes: -O, logs and cookies, else each address's name in -P's folder (-e sets them too). */
function wgetWrites(args: string[]): string[] {
  const p = parseOptions({ args, short: 'OoaPtTwQUeiBDIXARln', long: WGET_LONG });
  // `-e output_document=~/.zshrc` is -O as a wgetrc command.
  const settings = p.values('-e', '--execute').map((e) => e.match(/^\s*([\w-]+)\s*=\s*(.*)$/s)).filter((m): m is RegExpMatchArray => m !== null);
  const setting = (name: string): string[] => settings.filter((m) => m[1]!.replace(/[_-]/g, '').toLowerCase() === name).map((m) => m[2]!);
  const document = [...p.values('-O', '--output-document'), ...setting('outputdocument')].filter((f) => f !== '-');
  const logs = [...p.values('-o', '--output-file', '-a', '--append-output', '--save-cookies', '--rejected-log'), ...setting('logfile')];
  if (document.length || p.values('-O', '--output-document').length) return [...document, ...logs];
  const prefix = [...p.values('-P', '--directory-prefix'), ...setting('dirprefix')].pop() ?? '.';
  const fromServer = ['-r', '--recursive', '-m', '--mirror', '-p', '--page-requisites', '--content-disposition'].some((f) => p.flags.has(f));
  return [...logs, ...p.plain.map((u) => path.join(prefix, fromServer ? FROM_SERVER : urlName(u) || 'index.html'))];
}

/** tar's short options that take a value. */
const TAR_SHORT = 'fCTXbHKLNVgFI';
/** tar's arguments with the old style spelled out: `tar xzf a.tgz` is `tar -xzf a.tgz`. */
const tarArgs = (args: string[]): string[] => (args[0] && /^[A-Za-z]+$/.test(args[0]) ? [`-${args[0]}`, ...args.slice(1)] : args);

/** What tar writes: the folder it extracts into (anywhere with -P), or the archive it creates or adds to. */
function tarWrites(args: string[]): string[] {
  const p = parseOptions({ args: tarArgs(args), short: TAR_SHORT, long: TAR_LONG });
  const has = (...f: string[]): boolean => f.some((x) => p.flags.has(x));
  if (has('-x', '--extract', '--get')) {
    if (has('-P', '--absolute-names')) return ['/'];
    const into = p.values('-C', '--directory');
    return (into.length ? into : ['.']).map((d) => path.join(d, 'x'));
  }
  if (has('-c', '--create', '-r', '--append', '-u', '--update', '-A', '--concatenate', '--catenate', '--delete')) return p.values('-f', '--file').filter((f) => f !== '-');
  return [];
}

/** What patch writes: the file it is given (in -d's folder), -o, the reject file, backups by -B, and what is in -d. */
function patchWrites(args: string[]): string[] {
  const p = parseOptions({ args, short: 'BdDFiopVYzrg', long: PATCH_LONG });
  const [into] = p.values('-d', '--directory').slice(-1);
  const inDir = (f: string): string => (into !== undefined && !/^[/~$]/.test(f) ? path.join(into, f) : f);
  return [
    ...(into !== undefined ? [path.join(into, 'x')] : []),
    ...p.plain.slice(0, 1),
    ...p.values('-o', '--output', '-r', '--reject-file'),
    ...p.values('-B', '--prefix').map((b) => `${b}x`),
  ]
    .filter((f) => f !== '-')
    .map(inDir);
}

/** openssl's options whose value is a file it writes. */
const OPENSSL_OUT = new Set(['-out', '-keyout', '-writerand', '-outdir', '-keylogfile', '-sess_out', '-certout', '-respout', '-outfile', '-dumpdir']);

/** What openssl writes: `-out F`, `-keyout F`, `-writerand F`, the `.srl` serial file of `-CAcreateserial`. */
function opensslWrites(args: string[]): string[] {
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (OPENSSL_OUT.has(a) && args[i + 1] !== undefined) files.push(args[i + 1]!);
  }
  const ca = args.indexOf('-CA');
  if (args.includes('-CAcreateserial') && ca !== -1 && args[ca + 1] !== undefined) files.push(args[ca + 1]!.replace(/\.[^./]*$/, '') + '.srl');
  return files.filter((f) => f !== '-');
}

/** What ssh-keygen writes: the key given with -f and its .pub, unless the options only read it (-l, -y, -F…). */
function sshKeygenWrites(args: string[]): string[] {
  const p = parseOptions({ args, short: 'aCDEFfGIJMmNnOPRrSsTtVWwYzbd', long: [] });
  const has = (...f: string[]): boolean => f.some((x) => p.flags.has(x) || p.values(x).length > 0);
  const keys = p.values('-f');
  // `-Y sign` writes <file>.sig next to each file it signs.
  const signs = p.values('-Y').includes('sign') ? p.plain.map((f) => `${f}.sig`) : [];
  return has('-l', '-y', '-F', '-e', '-B') && !has('-p', '-R', '-H', '-U', '-A', '-c', '-k', '-g', '-i') ? signs : [...keys, ...keys.map((k) => `${k}.pub`), ...signs];
}

/** What zip writes: the archive (the first plain word, or -O), and -b's folder for temporary files. */
function zipWrites(args: string[]): string[] {
  const p = parseOptions({ args, short: 'btnxiPOsZ', long: ['--output-file', '--temp-path', '--exclude', '--include', '--password', '--suffixes', '--split-size'] });
  return [...p.plain.slice(0, 1), ...p.values('-O', '--output-file'), ...p.values('-b', '--temp-path').map((d) => path.join(d, 'x'))].filter((f) => f !== '-');
}

/** What `split [options] [file [prefix]]` writes: files starting with prefix (`x` when there is none). */
function splitWrites(args: string[]): string[] {
  const words = plainWords(args, ['-a', '-b', '-C', '-l', '-n', '-t', '-p', '--suffix-length', '--bytes', '--line-bytes', '--lines', '--number', '--separator']);
  return [words[1] ?? 'x'];
}

/** What xxd writes: its second plain word, in any mode (`xxd -r in out`). */
function xxdWrites(args: string[]): string[] {
  return plainWords(args, ['-c', '-g', '-l', '-s', '-o', '-n', '-cols', '-groupsize', '-len', '-seek', '-name']).slice(1, 2).filter((f) => f !== '-');
}

/** What sqlite3 writes: the database (a file unless it is :memory: or -readonly) and the files its dot-commands and SQL name. */
function sqliteWrites(args: string[]): string[] {
  const words = plainWords(args, ['-cmd', '-init', '-separator', '-newline', '-nullvalue', '-vfs', '-mmap', '-nonce', '-A']);
  const [db, ...sql] = words;
  const named: string[] = [];
  for (const text of [...sql, ...optionValues(args, ['-cmd'])]) {
    for (const m of text.matchAll(/(?:^|[;\n])\s*\.(?:output|once|backup|save|log|dump|clone|recover|excel|import|read)\s+(?:-\w+\s+)*('[^']*'|"[^"]*"|\S+)/gi)) named.push(m[1]!.replace(/^['"]|['"]$/g, ''));
    for (const m of text.matchAll(/\b(?:vacuum\s+into|attach(?:\s+database)?)\s+'([^']*)'/gi)) named.push(m[1]!);
    for (const m of text.matchAll(/\bwritefile\(\s*'([^']*)'/gi)) named.push(m[1]!);
    if (/\bwritefile\(\s*[^'\s]/i.test(text)) named.push(FROM_SERVER);
  }
  const database = db !== undefined && db !== '' && !db.startsWith(':memory:') && !args.includes('-readonly') ? [db] : [];
  return [...database, ...named.filter((f) => f !== '-' && f !== 'stdout' && f !== 'stderr')];
}

/**
 * The files chmod, chown or chgrp change: the plain words after the mode or the owner (`-x` and `-rw` are modes, not
 * options), or all of them with `--reference`, which takes the mode from a file.
 */
function ownedFiles(args: string[]): string[] {
  const words: string[] = [];
  let ended = false;
  for (const a of args) {
    if (ended || !a.startsWith('-') || /^-[rwxXst]+$/.test(a)) words.push(a);
    else if (a === '--') ended = true;
  }
  return args.some((a) => a === '--reference' || a.startsWith('--reference=')) ? words : words.slice(1);
}

/** Files a command writes by what it is: not what a build or a test run writes on the side. */
function writeTargets(cmd: string, args: string[]): string[] {
  const plain = args.filter((a) => !a.startsWith('-'));
  switch (cmd) {
    case 'tee':
    case 'touch':
    case 'mkdir':
    case 'rmdir':
    case 'truncate':
    case 'rm':
    case 'unlink':
    case 'shred':
    case 'sponge':
      return plain;
    case 'mv':
      return [...plain, ...copied(cmd, args)]; // and what it moves away
    case 'install':
      return flagSet(args).has('-d') ? plain : copied(cmd, args);
    case 'cp':
    case 'ln':
    case 'rsync':
    case 'ditto':
      return [...copied(cmd, args), ...(cmd === 'rsync' ? parseOptions({ args, short: 'T', long: ['--log-file', '--backup-dir', '--temp-dir', '--partial-dir'] }).values('--log-file', '--backup-dir', '-T', '--temp-dir', '--partial-dir').map((d) => path.join(d, 'x')) : [])];
    case 'curl':
      return curlWrites(args);
    case 'wget':
      return wgetWrites(args);
    case 'sort':
      return parseOptions({ args, short: 'kotST', long: ['--output', '--key', '--field-separator', '--buffer-size', '--temporary-directory', '--files0-from', '--batch-size', '--parallel', '--compress-program', '--random-source'] }).values('-o', '--output');
    case 'shuf':
      return parseOptions({ args, short: 'ino', long: ['--output', '--input-range', '--head-count', '--random-source'] }).values('-o', '--output');
    case 'iconv':
      return parseOptions({ args, short: 'fto', long: ['--output', '--from-code', '--to-code'] }).values('-o', '--output');
    case 'uniq':
      return plainWords(args, ['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']).slice(1, 2);
    case 'tar':
    case 'bsdtar':
      return tarWrites(args);
    case 'unzip': {
      const p = parseOptions({ args, short: 'dP', long: [] });
      if (['-p', '-l', '-t', '-v', '-Z', '-z'].some((f) => p.flags.has(f))) return [];
      return [path.join(p.values('-d').pop() ?? '.', 'x')];
    }
    case '7z':
    case '7za':
    case '7zz': {
      // `7z a|u|d archive` writes the archive; `x` and `e` write where -o says.
      if (['a', 'u', 'd', 'rn'].includes(args[0] ?? '')) return args.slice(1, 2).filter((a) => !a.startsWith('-'));
      if (!['x', 'e'].includes(args[0] ?? '')) return [];
      const out = args.find((a) => a.startsWith('-o'));
      return [path.join(out ? out.slice(2) : '.', 'x')];
    }
    case 'patch':
      return patchWrites(args);
    // Each file is replaced by its archive or what it unpacks to, in its folder.
    case 'gzip':
    case 'gunzip':
    case 'bzip2':
    case 'bunzip2':
    case 'xz':
    case 'unxz':
      return ['-c', '--stdout', '--to-stdout', '-t', '--test', '-l', '--list'].some((f) => flagSet(args).has(f)) ? [] : plain;
    case 'chmod':
    case 'chown':
    case 'chgrp':
      return ownedFiles(args);
    case 'dd':
      return args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3));
    case 'openssl':
      return opensslWrites(args);
    case 'ssh-keygen':
      return sshKeygenWrites(args);
    case 'zip':
      return zipWrites(args);
    case 'gpg':
    case 'gpg2':
      return optionValues(args, ['--output', '-o']).filter((f) => f !== '-');
    case 'base64':
      return parseOptions({ args, short: 'io', long: ['--output', '--input'] }).values('-o', '--output').filter((f) => f !== '-');
    case 'split':
      return splitWrites(args);
    case 'xxd':
      return xxdWrites(args);
    case 'sqlite3':
      return sqliteWrites(args);
    case 'awk':
    case 'gawk':
    case 'mawk':
    case 'nawk':
    case 'original-awk':
    case 'bwk-awk':
    case 'goawk':
      return awkWrites(args);
    case 'sed':
      return [...new Set(sedReadings(args).flatMap((sed) => [...(sed.inPlace ? sed.files : []), ...sed.scripts.flatMap((script) => sedEffects(script).writes)]))];
    case 'perl': {
      if (!args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith('--in-place'))) return [];
      // The files are the plain arguments after the script: the one given with -e/-f, else the first plain one.
      const files: string[] = [];
      let script = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === '-e' || a === '--expression' || a === '-f' || a === '--file') {
          i++;
          script = true;
        } else if (a.startsWith('-')) continue;
        else if (!script) script = true;
        else files.push(a);
      }
      return files;
    }
    default:
      return [];
  }
}

export { COPY_VALUED, SHELLS, TAR_LONG, TAR_SHORT, tarArgs, targetDirectory, writeTargets };
