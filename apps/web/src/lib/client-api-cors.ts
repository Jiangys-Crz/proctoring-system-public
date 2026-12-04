// Match the CORS contract used by installed desktop clients and mobile browsers.
export const clientApiCorsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'content-type,x-proctor-client,x-proctor-session-token,x-proctor-pair-poll-token,x-proctor-upload-ticket,authorization',
};

export function clientApiPreflight() {
  return new Response(null, { status: 204, headers: { ...clientApiCorsHeaders, 'Access-Control-Max-Age': '86400' } });
}
