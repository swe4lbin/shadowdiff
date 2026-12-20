import type { Endpoint, EndpointGroup, Environment, ProjectConfig } from '@shadowdiff/core';

/** Supported traffic-capture import formats. */
export type ImportFormat = 'har' | 'postman' | 'openapi';

/** Options accepted by every importer. */
export type ImportOptions = {
  /** Project name written into the ProjectConfig (default: 'imported'). */
  name?: string;
  /** Override the detected base URL for the generated environments. */
  baseUrl?: string;
};

/**
 * Result returned by every importer.
 *
 * `config` is a schema-valid ProjectConfig (its `groups` field is the list of
 * group ids, matching how shadowdiff stores configs on disk). `groups` holds
 * the full EndpointGroup objects that belong in `groups/<id>.json`. `warnings`
 * lists every field the importer had to drop or guess.
 */
export type ImportResult = {
  config: ProjectConfig;
  groups: EndpointGroup[];
  warnings: string[];
};

export type { Endpoint, EndpointGroup, Environment, ProjectConfig };
