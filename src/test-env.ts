/**
 * Preloaded by `bunfig.toml`. `make test` runs each file in its own global
 * (`--parallel`), so no file may rely on another having pointed the database
 * away from the default `./data`.
 */
process.env['LINEWATCH_DB'] = ':memory:'
