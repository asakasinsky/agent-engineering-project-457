.PHONY: setup start test lint format run eval

setup:
	pnpm install --frozen-lockfile --prefer-offline
start:
	node src/server.ts
test:
	pnpm test
lint:
	pnpm lint
format:
	pnpm format
run:
	node --env-file-if-exists=.env src/cli.ts $(INPUT) $(ARGS)
eval:
	node --env-file-if-exists=.env src/evals/cli.ts $(ARGS)
