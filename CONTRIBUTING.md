# Contributing to TrafficPulse

Thank you for your interest in TrafficPulse. This project builds open-source web traffic analytics for the agentic era.

## Code of Conduct

We commit to a friendly, safe, and welcoming environment for all contributors. Be respectful and constructive in discussions and reviews.

## Getting Started

1. Fork [TrafficPulse on GitHub](https://github.com/amalrn98/TrafficPulse) and clone your fork.

2. Install dependencies:
   ```bash
   npm install
   ```

3. Generate the Prisma client and push the local SQLite schema:
   ```bash
   npm run db:generate --workspace=@trafficpulse/dashboard
   npm run db:push --workspace=@trafficpulse/dashboard
   ```

4. Build all workspaces:
   ```bash
   npm run build
   ```

5. Run type checks, linting, and tests:
   ```bash
   npm run typecheck
   npm run lint
   npm test
   npm run check:ste100
   ```

6. Start the development server:
   ```bash
   npm run dev
   ```

## Adding New Bot Signatures

When you find a new AI crawler, search engine, or autonomous agent:

1. Open [`packages/classifier/src/signatures.ts`](packages/classifier/src/signatures.ts).
2. Add the pattern rule, category, actor family, and intent profile.
3. Add matching vendor metadata in [`packages/classifier/src/facts/vendors.ts`](packages/classifier/src/facts/vendors.ts) if needed.
4. Run `node scripts/vendor-coverage.mjs` if you changed `vendors.ts`.
5. Add a test case in [`packages/classifier/tests/classifier.test.ts`](packages/classifier/tests/classifier.test.ts).
6. Run `npm test` to verify all tests pass.

## Pull Request Guidelines

- Create a feature branch (`git checkout -b feat/new-agent-detector`).
- Use conventional commit messages (`feat: ...`, `fix: ...`, `docs: ...`).
- Keep prose in British English. Avoid em dashes, contractions, and semicolons in prose.
- Verify that tests, linting, type checks, and builds pass.
- Open a pull request against the `main` branch.
