import base from 'basalt-config/oxfmt.json' with { type: 'json' }

export default {
  ...base,
  ignorePatterns: [
    'drizzle/**',
    'docs/**',
    'web/dist/**',
    '**/*.md',
    '**/*.json',
    '**/*.jsonc',
    '**/*.yml',
  ],
}
