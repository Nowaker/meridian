import { createHash } from "node:crypto"

export function managedClaudeSdkChild(credential: Readonly<Record<"api" | "setup" | "first" | "renewed", string>>): string {
  const digests = Object.fromEntries(Object.entries(credential).map(([name, value]) =>
    [name, createHash("sha256").update(value).digest("hex")]))
  return `
    const {existsSync, readdirSync, readFileSync} = require('node:fs');
    const {join} = require('node:path');
    const {createHash} = require('node:crypto');
    const expected = ${JSON.stringify(digests)};
    const fingerprint = value => value && createHash('sha256').update(value).digest('hex');
    const path = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const digest = fingerprint(token);
    if (digest === expected.setup || fingerprint(process.env.ANTHROPIC_API_KEY) === expected.api) {
      process.stdout.write(path ? 'not-isolated' : digest === expected.setup ? 'setup' : 'api');
      process.exit(0);
    }
    const phase = digest === expected.first ? 'first' : digest === expected.renewed ? 'renewed' : 'native';
    const isolated = path && path !== process.env.CLAUDE_CONFIG_DIR && !existsSync(join(path, '.credentials.json'));
    const gates = join(process.env.MERIDIAN_SESSION_STORE_DIR, 'sdk-process-gates');
    const privateGate = token && readdirSync(gates).filter(name => name.endsWith('.gate'))
      .every(name => !readFileSync(join(gates, name), 'utf8').includes(token));
    process.stdout.write(phase === 'native' ? phase : isolated && privateGate ? phase : 'not-isolated');
  `
}
