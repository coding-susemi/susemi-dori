// One private connection per ACP process. Only the Senpi host executes tools.
import { connect } from 'node:net';
const pipe = connect(process.env.DORI_PIPE);
pipe.on('error', () => { process.exitCode = 1; });
pipe.on('close', () => process.stdin.destroy());
pipe.write(process.env.DORI_NONCE + '\n');
process.stdin.pipe(pipe).pipe(process.stdout);
