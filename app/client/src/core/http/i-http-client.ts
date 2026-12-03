export interface ResponseDecoder<T> {
  parse(value: unknown): T;
}
export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  rawBody?: Blob;
  responseType?: 'json' | 'blob';
  signal?: AbortSignal;
  authentication?: 'session' | 'public';
  headers?: Readonly<Record<string, string>>;
}
export interface IHttpClient {
  request<T>(path: string, decoder: ResponseDecoder<T>, options?: RequestOptions): Promise<T>;
}
