import { varlockNextConfigPlugin } from "@varlock/nextjs-integration/plugin";
import type { NextConfig } from "next";

const withVarlock = varlockNextConfigPlugin();

const nextConfig: NextConfig = {
	reactCompiler: true,
	transpilePackages: ["shiki", "@alchemy/shared", "@alchemy/ui"],
	typedRoutes: true,
};

export default withVarlock(nextConfig);
