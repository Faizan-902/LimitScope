export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export class RequestValidationError extends ApiError {
  constructor(message) {
    super(422, 'INVALID_REQUEST', message);
    this.name = 'RequestValidationError';
  }
}

export class ResourceNotFoundError extends ApiError {
  constructor() {
    super(404, 'NOT_FOUND', 'The requested record was not found');
    this.name = 'ResourceNotFoundError';
  }
}
