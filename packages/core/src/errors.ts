export class TemplateResolutionError extends Error {
  readonly code = "TEMPLATE_RESOLUTION_ERROR";

  constructor(
    message: string,
    readonly key: string,
  ) {
    super(message);
    this.name = "TemplateResolutionError";
  }
}

export class CircularDependencyError extends Error {
  readonly code = "CIRCULAR_DEPENDENCY_ERROR";

  constructor(
    message: string,
    readonly cycle: string[],
  ) {
    super(message);
    this.name = "CircularDependencyError";
  }
}

export class AuthError extends Error {
  readonly code = "AUTH_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

export class ConfigValidationError extends Error {
  readonly code = "CONFIG_VALIDATION_ERROR";

  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(message);
    this.name = "ConfigValidationError";
  }
}
