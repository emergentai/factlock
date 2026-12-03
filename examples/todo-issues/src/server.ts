export function start(port: number): void {
  // TODO(#12): read the port from the environment
  // TODO: handle SIGTERM gracefully
  console.log(`listening on ${port}`);
}
