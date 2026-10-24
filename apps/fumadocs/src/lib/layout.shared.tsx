import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

import { appName, gitConfig } from "./shared";

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: (
        <span className="inline-flex items-center gap-2 font-semibold">
          <span
            aria-hidden="true"
            className="inline-flex size-6 items-center justify-center rounded-md bg-fd-primary text-fd-primary-foreground text-sm"
          >
            ⚗
          </span>
          {appName}
        </span>
      ),
    },
    githubUrl: gitConfig
      ? `https://github.com/${gitConfig.user}/${gitConfig.repo}`
      : undefined,
  };
}
