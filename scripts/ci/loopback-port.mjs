import { createServer } from 'node:net';

// Ask the kernel for an unused loopback port. Callers must fail their own
// bind if another process takes the port before their service starts.
export async function loopbackPort() {
  const reservation = createServer();
  await new Promise((done, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', done);
  });
  const { port } = reservation.address();
  await new Promise((done, reject) =>
    reservation.close((error) => (error ? reject(error) : done())),
  );
  return port;
}
