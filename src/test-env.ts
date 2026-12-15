/**
 * Preloaded by `bunfig.toml`. `make test` runs each file in its own global
 * (`--parallel`), so no file may rely on another having pointed the database
 * away from the default `./data` or having set the bearer token: a host without
 * a token file (CI) cannot load `config` otherwise.
 */
process.env['LINEWATCH_DB'] = ':memory:'
process.env['LINEWATCH_TOKEN'] = 'test-token-not-the-real-one-padded'
