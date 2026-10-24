import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  // Generated tables (plans, ports, variables, locations) read the shared
  // catalog, which ships TypeScript sources.
  transpilePackages: ["@alchemy/shared"],
};

export default withMDX(config);
