import { initLogger } from "evlog";

// Keep test output readable; set TEST_LOGS=1 to see structured logs. The
// logger stays enabled (silent) because the Hono middleware needs `c.var.log`.
const quiet = process.env.TEST_LOGS !== "1";
initLogger({
	...(quiet ? { drain: () => undefined } : {}),
	env: { service: "alchemy-server-test" },
	silent: quiet,
});
