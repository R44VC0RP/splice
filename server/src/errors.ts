export class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = new.target.name
  }
}

export class OpError extends HttpError {
  constructor(message: string) {
    super(400, message)
  }
}

export class ForbiddenError extends HttpError {
  constructor(message: string) {
    super(403, message)
  }
}

export class NotFoundError extends HttpError {
  constructor(message: string) {
    super(404, message)
  }
}

export class ConflictError extends HttpError {
  constructor(message: string) {
    super(409, message)
  }
}

export class PayloadTooLargeError extends HttpError {
  constructor(message: string) {
    super(413, message)
  }
}

export class UnsupportedMediaTypeError extends HttpError {
  constructor(message: string) {
    super(415, message)
  }
}

export class ServiceUnavailableError extends HttpError {
  constructor(message: string) {
    super(503, message)
  }
}