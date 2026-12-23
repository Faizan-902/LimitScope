export class DatabaseOperationError extends Error {
  constructor() {
    super('Database operation failed');
    this.name = 'DatabaseOperationError';
  }
}

export class DatabaseCapacityError extends Error {
  constructor() {
    super('Local record capacity has been reached');
    this.name = 'DatabaseCapacityError';
  }
}

export class DatabaseAccountConflictError extends Error {
  constructor() {
    super('An account with this email address already exists');
    this.name = 'DatabaseAccountConflictError';
  }
}

export class DatabaseConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DatabaseConfigurationError';
  }
}
