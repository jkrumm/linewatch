import base from 'basalt-config/oxfmt.json' with { type: 'json' }

export default {
  ...base,
  ignorePatterns: ['drizzle/**', 'docs/**', '**/*.md', '**/*.json', '**/*.jsonc', '**/*.yml'],
}
