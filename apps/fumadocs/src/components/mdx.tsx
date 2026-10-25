import { Accordion, Accordions } from "fumadocs-ui/components/accordion";
import { Callout } from "fumadocs-ui/components/callout";
import { Card, Cards } from "fumadocs-ui/components/card";
import { Step, Steps } from "fumadocs-ui/components/steps";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";

import {
  BackupSlotsTable,
  Fact,
  GameFacts,
  GamePorts,
  GameVariables,
  LocationList,
  PlanTable,
} from "@/components/catalog";
import {
  AuditCsvColumns,
  LogDrainTable,
  MetricsTable,
  PlatformAlertsTable,
  StatusComponentsTable,
} from "@/components/observability";

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    Accordion,
    Accordions,
    AuditCsvColumns,
    BackupSlotsTable,
    Callout,
    Card,
    Cards,
    Fact,
    GameFacts,
    GamePorts,
    GameVariables,
    LocationList,
    LogDrainTable,
    MetricsTable,
    PlanTable,
    PlatformAlertsTable,
    Step,
    StatusComponentsTable,
    Steps,
    Tab,
    Tabs,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
