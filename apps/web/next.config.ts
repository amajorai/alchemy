import { varlockNextConfigPlugin } from "@varlock/nextjs-integration/plugin";
import type { NextConfig } from "next";

import { productionDocsUrlProblem } from "./src/lib/site";

const withVarlock = varlockNextConfigPlugin();

// v5 B8: a production build never ships docs links to localhost.
const docsProblem = productionDocsUrlProblem({
	ALLOW_LOCAL_DOCS_URL: process.env.ALLOW_LOCAL_DOCS_URL,
	NEXT_PUBLIC_DOCS_URL: process.env.NEXT_PUBLIC_DOCS_URL,
	NODE_ENV: process.env.NODE_ENV,
});
if (docsProblem) {
	throw new Error(docsProblem);
}

const nextConfig: NextConfig = {
	reactCompiler: true,
	transpilePackages: ["shiki", "@alchemy/shared", "@alchemy/ui"],
	typedRoutes: true,
};

export default withVarlock(nextConfig);
