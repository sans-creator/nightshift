# Dependency Night Shift

See SPEC.md for the design.

## Configuration

Copy `.env.example` to `.env` and fill in every variable. The `.env` file is
gitignored and never committed.

Node loads it natively, with no extra dependency, through `--env-file`:

```sh
pnpm build
pnpm start                              # runs: node --env-file=.env dist/index.js
node --env-file=.env dist/<entry>.js    # any other entry point
```

`loadConfig()` in `src/config.ts` validates `process.env` and reports every
missing or invalid variable at once.
