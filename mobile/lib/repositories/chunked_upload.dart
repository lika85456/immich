import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart';

/// Larger files go through `/chunked-upload`, because Cloudflare rejects request bodies over 100 MB.
const int kChunkedUploadMinBytes = 90 * 1024 * 1024;
const int kUploadChunkBytes = 8 * 1024 * 1024;
const int _maxRetries = 5;

sealed class _Step {
  const _Step();
}

final class _Probe extends _Step {
  const _Probe();
}

final class _Send extends _Step {
  const _Send(this.offset);
  final int offset;
}

final class _Finish extends _Step {
  const _Finish();
}

final class _Done extends _Step {
  const _Done(this.response);
  final Response response;
}

final class _Fallback extends _Step {
  const _Fallback();
}

/// Sends [file] in chunks when it is larger than [kChunkedUploadMinBytes].
///
/// Returns the final `/finish` response, which has the same shape as a `POST /assets` response,
/// or null when the caller must send the normal single request: the file is small enough,
/// or the server has no chunked upload route.
Future<StreamedResponse?> sendChunkedUpload(
  Client client, {
  required String endpoint,
  required File file,
  required String originalFileName,
  required Map<String, String> fields,
  required Completer<void>? cancelToken,
  void Function(int bytes, int totalBytes)? onProgress,
  Duration retryDelay = const Duration(seconds: 1),
  Duration pollDelay = const Duration(seconds: 3),
}) async {
  final length = file.lengthSync();
  if (length <= kChunkedUploadMinBytes) {
    return null;
  }
  final key = [fields['deviceId'], fields['deviceAssetId'], originalFileName, length, fields['fileModifiedAt']];
  final id = sha1.convert(utf8.encode(key.join('|'))).toString();
  final upload = _ChunkedUpload(
    client: client,
    url: Uri.parse('$endpoint/chunked-upload/$id'),
    file: file,
    length: length,
    originalFileName: originalFileName,
    fields: fields,
    cancelToken: cancelToken,
    onProgress: onProgress,
    retryDelay: retryDelay,
    pollDelay: pollDelay,
  );

  _Step step = const _Probe();
  while (true) {
    switch (step) {
      case _Probe():
        step = await upload.probe();
      case _Send(:final offset):
        step = await upload.send(offset);
      case _Finish():
        step = await upload.finish();
      case _Fallback():
        return null;
      case _Done(:final response):
        return StreamedResponse(
          ByteStream.fromBytes(response.bodyBytes),
          response.statusCode,
          headers: response.headers,
          reasonPhrase: response.reasonPhrase,
          request: response.request,
        );
    }
  }
}

class _ChunkedUpload {
  _ChunkedUpload({
    required this.client,
    required this.url,
    required this.file,
    required this.length,
    required this.originalFileName,
    required this.fields,
    required this.cancelToken,
    required this.onProgress,
    required this.retryDelay,
    required this.pollDelay,
  });

  final Client client;
  final Uri url;
  final File file;
  final int length;
  final String originalFileName;
  final Map<String, String> fields;
  final Completer<void>? cancelToken;
  final void Function(int bytes, int totalBytes)? onProgress;
  final Duration retryDelay;
  final Duration pollDelay;

  Future<_Step> probe() async {
    final response = await _sendWithRetry(() => _chunkRequest(0, 0));
    return response.statusCode == 404 ? const _Fallback() : _afterPut(response);
  }

  Future<_Step> send(int offset) async {
    final chunkLength = length - offset < kUploadChunkBytes ? length - offset : kUploadChunkBytes;
    return _afterPut(await _sendWithRetry(() => _chunkRequest(offset, chunkLength)));
  }

  Future<_Step> finish() async {
    final response = await _sendWithRetry(_finishRequest);
    switch (response.statusCode) {
      case 202:
        await _wait(pollDelay);
        return const _Finish();
      case 409:
        return _resumeAt(response);
      default:
        return _Done(response);
    }
  }

  _Step _afterPut(Response response) =>
      response.statusCode == 200 || response.statusCode == 409 ? _resumeAt(response) : _Done(response);

  _Step _resumeAt(Response response) {
    final size = (jsonDecode(response.body) as Map<String, dynamic>)['size'];
    if (size is! int || size < 0 || size > length) {
      throw ClientException('Chunked upload: unexpected size $size', url);
    }
    return size == length ? const _Finish() : _Send(size);
  }

  BaseRequest _chunkRequest(int offset, int chunkLength) {
    final body = file.openRead(offset, offset + chunkLength);
    var sent = offset;
    return _ChunkRequest(
        url,
        onProgress == null
            ? body
            : body.map((data) {
                sent += data.length;
                onProgress!(sent, length);
                return data;
              }),
        abortTrigger: cancelToken?.future,
      )
      ..contentLength = chunkLength
      ..headers.addAll({
        'Upload-Offset': '$offset',
        'Upload-Length': '$length',
        'Content-Type': 'application/octet-stream',
      });
  }

  BaseRequest _finishRequest() =>
      AbortableRequest('POST', url.replace(path: '${url.path}/finish'), abortTrigger: cancelToken?.future)
        ..headers['Content-Type'] = 'application/json'
        ..body = jsonEncode({'originalFileName': originalFileName, 'size': length, 'fields': fields});

  /// Retries network errors, 423 and 5xx. Returns the last response once retries run out.
  Future<Response> _sendWithRetry(BaseRequest Function() build) async {
    for (var attempt = 0; ; attempt++) {
      _throwIfCancelled();
      try {
        final response = await Response.fromStream(await client.send(build()));
        final transient = response.statusCode == 423 || response.statusCode >= 500;
        if (!transient || attempt == _maxRetries) {
          return response;
        }
      } on RequestAbortedException {
        rethrow;
      } on ClientException {
        if (attempt == _maxRetries) {
          rethrow;
        }
      }
      await _wait(retryDelay * (1 << attempt));
    }
  }

  Future<void> _wait(Duration delay) async {
    final elapsed = Completer<void>();
    final timer = Timer(delay, elapsed.complete);
    await Future.any([elapsed.future, if (cancelToken != null) cancelToken!.future]);
    timer.cancel();
    _throwIfCancelled();
  }

  void _throwIfCancelled() {
    if (cancelToken?.isCompleted ?? false) {
      throw RequestAbortedException(url);
    }
  }
}

class _ChunkRequest extends BaseRequest with Abortable {
  _ChunkRequest(Uri url, this._body, {this.abortTrigger}) : super('PUT', url);

  final Stream<List<int>> _body;

  @override
  final Future<void>? abortTrigger;

  @override
  ByteStream finalize() {
    super.finalize();
    return ByteStream(_body);
  }
}
