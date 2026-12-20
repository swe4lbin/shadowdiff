import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { CodebaseAnalyzer } from './base.js';
import type { AnalyzerResult, RouteInfo, ParamInfo, HttpMethod } from '../types.js';

const HTTP_METHOD_ATTRS: Record<string, HttpMethod> = {
  HttpGet: 'GET',
  HttpPost: 'POST',
  HttpPut: 'PUT',
  HttpPatch: 'PATCH',
  HttpDelete: 'DELETE',
};

async function findFiles(dir: string, pattern: RegExp): Promise<string[]> {
  const results: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await findFiles(fullPath, pattern);
      results.push(...nested);
    } else if (pattern.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function extractRouteTemplate(attrArgs: string): string {
  const m = attrArgs.match(/["']([^"']+)["']/);
  return m?.[1] ?? '';
}

function parseMethodParams(signature: string): ParamInfo[] {
  const params: ParamInfo[] = [];
  const parenMatch = signature.match(/\(([^)]*)\)/);
  if (!parenMatch?.[1]?.trim()) return params;

  for (const rawParam of parenMatch[1].split(',')) {
    const part = rawParam.trim();
    if (!part) continue;

    let source: ParamInfo['source'] = 'query';
    let required = false;

    if (/\[FromBody\]/.test(part)) {
      source = 'body';
      required = true;
    } else if (/\[FromRoute\]/.test(part)) {
      source = 'path';
      required = true;
    } else if (/\[FromHeader\]/.test(part)) {
      source = 'header';
      required = false;
    } else if (/\[FromQuery\]/.test(part)) {
      source = 'query';
      required = false;
    }

    const cleanPart = part.replace(/\[[^\]]*\]\s*/g, '').trim();
    const tokens = cleanPart.split(/\s+/);
    const typeName = tokens.at(-2) ?? 'string';
    const nameToken = tokens.at(-1) ?? '';
    const name = nameToken.split('=')[0]?.trim() ?? nameToken;
    if (!name) continue;

    const hasDefault = nameToken.includes('=');
    params.push({ name, source, type: typeName, required: required || (!hasDefault && source !== 'query') });
  }
  return params;
}

function parseControllerFile(content: string, filePath: string): RouteInfo[] {
  const routes: RouteInfo[] = [];

  const controllerRouteMatch = content.match(/\[Route\(\s*["']([^"']*)["']\s*\)\]/);
  const controllerBase = controllerRouteMatch?.[1] ?? '';

  const actionPattern =
    /\[(HttpGet|HttpPost|HttpPut|HttpPatch|HttpDelete)(?:\(([^)]*)\))?\]\s*(?:\[[^\]]*\]\s*)*(?:public\s+)?(?:async\s+)?[\w<>\[\]?,\s]+\s+(\w+)\s*(\([^)]*\))/g;

  let match: RegExpExecArray | null;
  while ((match = actionPattern.exec(content)) !== null) {
    const attrName = match[1] as string;
    const attrArgs = match[2] ?? '';
    const actionName = match[3] as string;
    const signature = match[4] as string;

    const method = HTTP_METHOD_ATTRS[attrName];
    if (!method) continue;

    const actionTemplate = attrArgs ? extractRouteTemplate(attrArgs) : '';
    const rawPath = [controllerBase, actionTemplate].filter(Boolean).join('/');
    const path = ('/' + rawPath.replace(/^\//, '').replace(/\[controller\]/i, filePath.replace(/.*[\\/](\w+)Controller\.cs$/, '$1').toLowerCase()))
      .replace(/\{(\w+):[^}]+\}/g, '{$1}');  // strip route constraints: {id:guid} → {id}

    const parameters = parseMethodParams(signature);
    const bodyParam = parameters.find(p => p.source === 'body');

    const route: RouteInfo = {
      method,
      path,
      controllerFile: filePath,
      actionName,
      parameters,
    };
    if (bodyParam?.type !== undefined) route.bodyType = bodyParam.type;
    routes.push(route);
  }

  return routes;
}

export const dotnetAnalyzer: CodebaseAnalyzer = {
  name: 'dotnet',

  async canAnalyze(rootPath: string): Promise<boolean> {
    const csprojFiles = await findFiles(rootPath, /\.csproj$/);
    return csprojFiles.length > 0;
  },

  async analyze(rootPath: string): Promise<AnalyzerResult> {
    const warnings: string[] = [];
    const controllerFiles = await findFiles(rootPath, /Controller\.cs$/);

    if (controllerFiles.length === 0) {
      warnings.push('No *Controller.cs files found under the given root path.');
    }

    const routes: RouteInfo[] = [];
    const authHints: string[] = [];

    for (const filePath of controllerFiles) {
      let content: string;
      try {
        content = await readFile(filePath, 'utf-8');
      } catch {
        warnings.push(`Could not read ${relative(rootPath, filePath)}`);
        continue;
      }

      if (/\[Authorize\]|\[AllowAnonymous\]|IAuthorizationService|ClaimsPrincipal/.test(content)) {
        authHints.push(relative(rootPath, filePath));
      }

      const fileRoutes = parseControllerFile(content, filePath);
      routes.push(...fileRoutes);
    }

    // Deduplicate by method+path — same route registered in multiple controllers
    const seen = new Set<string>();
    const dedupedRoutes = routes.filter(r => {
      const key = `${r.method}:${r.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    return { routes: dedupedRoutes, authHints, warnings };
  },
};
