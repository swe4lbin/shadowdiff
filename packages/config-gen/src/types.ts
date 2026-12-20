import type { EndpointGroup, Auth } from '@shadowdiff/core';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type ParamInfo = {
  name: string;
  source: 'path' | 'query' | 'body' | 'header';
  type: string;
  required: boolean;
};

export type RouteInfo = {
  method: HttpMethod;
  path: string;
  controllerFile: string;
  actionName: string;
  parameters: ParamInfo[];
  bodyType?: string;
  responseType?: string;
};

export type AnalyzerResult = {
  routes: RouteInfo[];
  authHints: string[];
  warnings: string[];
};

export type AuthSkeleton = Auth;

export type GeneratedConfig = {
  group: EndpointGroup;
  authSkeleton: Auth;
  warnings: string[];
};
