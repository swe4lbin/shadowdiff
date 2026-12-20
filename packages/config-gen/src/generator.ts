import type { Endpoint, EndpointGroup } from '@shadowdiff/core';
import { dotnetAnalyzer } from './analyzers/dotnet.js';
import type { CodebaseAnalyzer } from './analyzers/base.js';
import type { RouteInfo, GeneratedConfig } from './types.js';

export type GenerateOptions = {
  referenceRootPath?: string;
};

/** Deterministic analyzers, tried in order; the first whose canAnalyze() matches wins. */
const ANALYZERS: CodebaseAnalyzer[] = [dotnetAnalyzer];

function routeToId(route: RouteInfo): string {
  return `${route.method.toLowerCase()}-${route.path.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')}`;
}

function routeToEndpoint(route: RouteInfo): Endpoint {
  const pathParameters: Record<string, string> = {};
  const queryParameters: Record<string, string> = {};

  for (const param of route.parameters) {
    if (param.source === 'path') {
      pathParameters[param.name] = `<${param.name}>`;
    } else if (param.source === 'query') {
      queryParameters[param.name] = `<${param.name}>`;
    }
  }

  return {
    id: routeToId(route),
    name: route.actionName,
    method: route.method,
    path: route.path,
    ...(Object.keys(pathParameters).length > 0 ? { pathParameters } : {}),
    ...(Object.keys(queryParameters).length > 0 ? { queryParameters } : {}),
  };
}

export async function generate(
  rootPath: string,
  _options: GenerateOptions = {},
): Promise<GeneratedConfig> {
  let selectedAnalyzer: CodebaseAnalyzer | undefined;
  for (const analyzer of ANALYZERS) {
    if (await analyzer.canAnalyze(rootPath)) {
      selectedAnalyzer = analyzer;
      break;
    }
  }

  const groupName = rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? 'generated';
  const group: EndpointGroup = {
    id: groupName.toLowerCase().replace(/[^a-z0-9]/g, '-'),
    name: groupName,
    endpoints: [],
  };
  // Auth is never inferred: the user fills in the environment auth by hand.
  const authSkeleton = { type: 'custom' as const, script: '<fill-in>' };

  if (!selectedAnalyzer) {
    return {
      group,
      authSkeleton,
      warnings: [
        'No supported analyzer for this codebase (only ASP.NET controllers). ' +
          'Use `shadowdiff import` with a HAR / Postman / OpenAPI file.',
      ],
    };
  }

  const analyzerResult = await selectedAnalyzer.analyze(rootPath);
  const endpoints: Endpoint[] = analyzerResult.routes.map(routeToEndpoint);

  return {
    group: { ...group, endpoints },
    authSkeleton,
    warnings: [
      ...analyzerResult.warnings,
      'Dependency links (dependsOn / captureAs) are not inferred; add them by hand where needed.',
    ],
  };
}
