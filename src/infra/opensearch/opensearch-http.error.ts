interface OpenSearchHttpErrorParams {
    readonly status: number | null;
    readonly responseBody: unknown;
    readonly message: string;
}

export class OpenSearchHttpError extends Error {
    readonly status: number | null;
    readonly responseBody: unknown;

    constructor({ status, responseBody, message }: OpenSearchHttpErrorParams, options?: ErrorOptions) {
        super(message, options);
        this.name = OpenSearchHttpError.name;
        this.status = status;
        this.responseBody = responseBody;
    }

    get isNotFound(): boolean {
        return this.status === 404;
    }
}
