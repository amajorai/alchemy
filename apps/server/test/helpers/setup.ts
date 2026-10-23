import { initLogger } from "evlog";

// Keep test output readable; set TEST_LOGS=1 to see structured logs.
initLogger({
	enabled: process.env.TEST_LOGS === "1",
	env: { service: "alchemy-server-test" },
});
