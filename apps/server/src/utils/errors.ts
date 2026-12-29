export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function notFound(code: string, message: string): AppError {
  return new AppError(404, code, message);
}

export function badRequest(code: string, message: string): AppError {
  return new AppError(400, code, message);
}

export function conflict(code: string, message: string): AppError {
  return new AppError(409, code, message);
}

export function payloadTooLarge(code: string, message: string): AppError {
  return new AppError(413, code, message);
}
