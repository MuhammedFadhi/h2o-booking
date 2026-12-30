// One long-lived psql session against the ISOLATED test database only. Everything the UI harness does runs inside a
// single transaction that is rolled back at the end, so the test database is left exactly as it was.
// Connection details come from the environment set by run-ui-tests.ps1 (which dot-sources common.ps1); no password here.
import { spawn } from 'node:child_process';

// Objects and arrays travel as JSON, exactly as the Supabase client sends them for jsonb arguments.
const q = v => v === null || v === undefined ? 'NULL' : typeof v === 'number' || typeof v === 'boolean' ? String(v)
  : `'${(typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/'/g, "''")}'`;

export class PgSession {
  constructor(env) {
    this.env = env; this.buf = ''; this.waiters = []; this.chain = Promise.resolve(); this.n = 0;
  }
  start() {
    const e = this.env;
    const args = ['-h', e.PGHOST, '-p', e.PGPORT, '-U', e.PGUSER, '-d', e.PGDATABASE, '-X', '-w', '-At', '-v', 'ON_ERROR_STOP=1', '-f', e.GUARD_FILE, '-f', '-'];
    // 2>&1 through cmd so error text and results arrive in order on one stream
    const cmd = `"${e.PSQL}" ${args.map(a => `"${a}"`).join(' ')} 2>&1`;
    this.p = spawn('cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], { env: { ...process.env, PGPASSFILE: e.PGPASSFILE }, windowsVerbatimArguments: true });
    this.p.stdout.on('data', d => { this.buf += d.toString(); this.flush(); });
    this.p.on('exit', c => { this.exited = c; this.flush(); });
    return this;
  }
  flush() {
    for (const w of [...this.waiters]) {
      const m = w.re.exec(this.buf);
      if (m) { this.buf = this.buf.slice(m.index + m[0].length); this.waiters = this.waiters.filter(x => x !== w); w.res(m); }
      else if (this.exited !== undefined) { this.waiters = this.waiters.filter(x => x !== w); w.rej(new Error('psql exited: ' + this.buf.slice(-400))); }
    }
  }
  waitFor(re) { return new Promise((res, rej) => { this.waiters.push({ re, res, rej }); this.flush(); }); }
  send(s) { this.p.stdin.write(s + '\n'); }
  // Raw statements as the superuser of the test cluster (fixtures, module state). Returns nothing.
  async exec(sql) {
    return this.chain = this.chain.then(async () => {
      const id = ++this.n;
      this.send(`\\set ON_ERROR_STOP off\nRESET ROLE;\n${sql}\n\\echo ##DONE${id}`);
      const m = await this.waitFor(new RegExp(`([\\s\\S]*?)##DONE${id}`));
      if (process.env.PG_DEBUG) console.log('EXEC OUT>>' + m[1].slice(-1500));
      const errs = m[1].split(/\r?\n/).filter(l => /ERROR:/.test(l));
      if (errs.length) throw new Error('setup SQL failed: ' + errs.slice(0, 3).join(' | '));
    });
  }
  // Call public.<fn>(named args) as an authenticated browser user. Mirrors what PostgREST does: forged-proof claims in the
  // session, role authenticated, SECURITY DEFINER wrappers decide everything. Returns { data } or { error: { message } }.
  async rpc(fn, args, who) {
    return this.chain = this.chain.then(async () => {
      const id = ++this.n;
      if (!/^inv_[a-z_]+$|^[a-z_]+$/.test(fn)) throw new Error('bad function name');
      const named = Object.entries(args || {}).map(([k, v]) => `${k} => ${q(v)}`).join(', ');
      const claims = JSON.stringify({ sub: who.id, email: who.email, role: 'authenticated' });
      this.send([
        '\\set ON_ERROR_STOP off', `SAVEPOINT sp${id};`, 'RESET ROLE;',
        `SELECT set_config('request.jwt.claims', ${q(claims)}, true);`,
        'SET LOCAL ROLE authenticated;',
        `\\echo ##B${id}`,
        `SELECT public.${fn}(${named})::text;`,
        `\\echo ##E${id}`,
        '\\if :ERROR', `\\echo ##ERR :LAST_ERROR_MESSAGE`, `ROLLBACK TO sp${id};`, '\\else', `RELEASE sp${id};`, '\\endif',
        'RESET ROLE;', `\\echo ##DONE${id}`].join('\n'));
      const m = await this.waitFor(new RegExp(`([\\s\\S]*?)##B${id}\\r?\\n([\\s\\S]*?)##DONE${id}`));
      if (process.env.PG_DEBUG) console.log('PRE>>' + m[1].slice(-800));
      const body = m[2];
      if (process.env.PG_DEBUG) console.log('RPC OUT>>' + body.slice(0, 1200));
      const err = /##ERR (.*)/.exec(body);
      if (err) return { error: { message: err[1].trim() } };
      const out = body.split(`##E${id}`)[0].trim();
      if (out === '') return { data: null };
      try { return { data: JSON.parse(out) }; } catch { return { data: out }; }
    });
  }
  async end(commit = false) {
    await this.exec(commit ? 'COMMIT;' : 'ROLLBACK;');
    this.p.stdin.end();
  }
}
