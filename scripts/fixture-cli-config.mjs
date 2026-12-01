export function requireFixtureCliConfig(env) {
  if (!env.SOMEWHERE_CONFIG_DIR?.trim()) {
    throw new Error('CLI fixture requires SOMEWHERE_CONFIG_DIR. Set it to the test fixture directory before starting the CLI.');
  }
  return env;
}
