import { onRequest as fileOnRequest } from '../file/[[path]].js';

const BASE64_URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function decodeBase64Url(value) {
  if (!BASE64_URL_PATTERN.test(value)) {
    throw new Error('Invalid media route');
  }

  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export async function onRequest(context) {
  const { request, params } = context;

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    });
  }

  let fileId;
  try {
    const routeToken = Array.isArray(params.path)
      ? params.path.join(",")
      : (params.path || '');
    fileId = decodeBase64Url(routeToken);
  } catch {
    return new Response('Invalid media route', {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  if (!fileId || fileId.includes('\0')) {
    return new Response('Invalid media route', {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const requestUrl = new URL(request.url);
  const filePath = fileId.split('/').map(encodeURIComponent).join('/');
  const fileUrl = new URL(`/file/${filePath}`, requestUrl.origin);
  fileUrl.search = requestUrl.search;
  const fileRequest = new Request(fileUrl.toString(), request);

  return fileOnRequest({
    ...context,
    request: fileRequest,
    params: { ...params, path: fileId },
  });
}
