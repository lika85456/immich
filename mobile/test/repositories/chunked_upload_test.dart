import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:background_downloader/background_downloader.dart';
import 'package:crypto/crypto.dart';
import 'package:drift/drift.dart';
import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/services/store.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/store.repository.dart';
import 'package:immich_mobile/repositories/chunked_upload.dart';
import 'package:immich_mobile/repositories/upload.repository.dart';

const _endpoint = 'http://demo.immich.app/api';
const _mib = 1024 * 1024;
const _fields = {
  'deviceAssetId': 'asset-1',
  'deviceId': 'device-1',
  'fileCreatedAt': '2026-01-01T00:00:00.000Z',
  'fileModifiedAt': '2026-01-02T00:00:00.000Z',
  'isFavorite': 'false',
  'duration': '0',
};

class _NoStorage extends Fake implements PersistentStorage {
  @override
  Future<void> initialize() async {}
}

typedef _Seen = ({String method, String path, int? offset, int? uploadLength, String? contentType, int bodyLength});

/// Follows the server side of the chunked upload contract. [fault] can answer a request instead.
class _FakeServer {
  _FakeServer(this.expected) : part = Uint8List(expected.length);

  final Uint8List expected;
  final Uint8List part;
  int size = 0;
  bool hasRoute = true;
  final seen = <_Seen>[];
  final finishBodies = <Map<String, dynamic>>[];
  final finishReplies = <http.StreamedResponse>[];
  Future<http.StreamedResponse?> Function(int index, http.ByteStream body)? fault;

  late final client = MockClient.streaming(_handle);

  List<int> get putOffsets => [
    for (final s in seen)
      if (s.method == 'PUT') s.offset!,
  ];

  Future<http.StreamedResponse> _handle(http.BaseRequest request, http.ByteStream body) async {
    final index = seen.length;
    var bodyLength = 0;
    final counted = http.ByteStream(
      body.map((data) {
        bodyLength += data.length;
        return data;
      }),
    );
    final offset = int.tryParse(request.headers['Upload-Offset'] ?? '');
    void record() => seen.add((
      method: request.method,
      path: request.url.path,
      offset: offset,
      uploadLength: int.tryParse(request.headers['Upload-Length'] ?? ''),
      contentType: request.headers['Content-Type'],
      bodyLength: bodyLength,
    ));

    try {
      final injected = await fault?.call(index, http.ByteStream(_append(counted)));
      if (injected != null) {
        await counted.drain<void>();
        return injected;
      }
      if (request.url.path == '/api/assets') {
        await counted.drain<void>();
        return _json(201, {'id': 'single-1'});
      }
      if (!hasRoute) {
        await counted.drain<void>();
        return _json(404, {'message': 'Cannot PUT'});
      }
      if (request.method == 'PUT') {
        if (offset != size) {
          await counted.drain<void>();
          return _json(409, {'size': size});
        }
        await _append(counted).drain<void>();
        return _json(200, {'size': size});
      }
      final finish = jsonDecode(await counted.bytesToString()) as Map<String, dynamic>;
      finishBodies.add(finish);
      if (finishReplies.isNotEmpty) {
        return finishReplies.removeAt(0);
      }
      if (finish['size'] != size) {
        return _json(409, {'size': size});
      }
      return _json(201, {'id': 'remote-1', 'status': 'created'});
    } finally {
      record();
    }
  }

  Stream<List<int>> _append(Stream<List<int>> body) => body.map((data) {
    part.setRange(size, size + data.length, data);
    size += data.length;
    return data;
  });
}

http.StreamedResponse _json(int status, Object body) =>
    http.StreamedResponse(Stream.value(utf8.encode(jsonEncode(body))), status);

void main() {
  late Directory dir;
  late File large;
  late Uint8List largeBytes;
  late _FakeServer server;
  late UploadRepository sut;

  const largeLength = 95 * _mib + 123;
  final expectedId = sha1
      .convert(utf8.encode('device-1|asset-1|VID_1.mp4|$largeLength|2026-01-02T00:00:00.000Z'))
      .toString();

  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    FileDownloader(persistentStorage: _NoStorage());
    final db = Drift(DatabaseConnection(NativeDatabase.memory(), closeStreamsSynchronously: true));
    await StoreService.init(storeRepository: StoreRepository(db));
    await Store.put(StoreKey.serverEndpoint, _endpoint);
    dir = Directory.systemTemp.createTempSync();
    // a prime period, so a chunk sent from the wrong offset never matches by accident
    largeBytes = Uint8List.fromList(List.generate(largeLength, (i) => i % 251));
    large = File('${dir.path}/VID_1.mp4')..writeAsBytesSync(largeBytes);
  });

  tearDownAll(() => dir.deleteSync(recursive: true));

  setUp(() {
    server = _FakeServer(largeBytes);
    sut = UploadRepository();
  });

  Future<UploadResult> upload(File file, {Completer<void>? cancelToken, void Function(int, int)? onProgress}) =>
      sut.uploadFile(
        file: file,
        originalFileName: 'VID_1.mp4',
        fields: _fields,
        cancelToken: cancelToken,
        onProgress: onProgress,
        logContext: 'asset-1',
        httpClient: server.client,
      );

  Future<http.StreamedResponse?> sendChunked({Completer<void>? cancelToken, Duration retryDelay = Duration.zero}) =>
      sendChunkedUpload(
        server.client,
        endpoint: _endpoint,
        file: large,
        originalFileName: 'VID_1.mp4',
        fields: _fields,
        cancelToken: cancelToken,
        retryDelay: retryDelay,
        pollDelay: Duration.zero,
      );

  List<int> chunkOffsetsFrom(int start) => [for (var o = start; o < largeLength; o += 8 * _mib) o];

  test('sends a large file as an empty probe, 8 MiB chunks and a finish', () async {
    final progress = <int>[];

    final result = await upload(
      large,
      onProgress: (bytes, total) {
        expect(total, largeLength);
        progress.add(bytes);
      },
    );

    expect(result.isSuccess, isTrue);
    expect(result.remoteAssetId, 'remote-1');
    final puts = server.seen.where((s) => s.method == 'PUT').toList();
    expect(puts.map((s) => s.offset), [0, ...chunkOffsetsFrom(0)]);
    expect(puts.map((s) => s.bodyLength), [0, ...List.filled(11, 8 * _mib), 7 * _mib + 123]);
    expect(puts.map((s) => s.uploadLength).toSet(), {largeLength});
    expect(puts.map((s) => s.contentType).toSet(), {'application/octet-stream'});
    expect(server.seen.map((s) => s.path).toSet(), {
      '/api/chunked-upload/$expectedId',
      '/api/chunked-upload/$expectedId/finish',
    });
    expect(sha1.convert(server.part), sha1.convert(largeBytes));
    expect(server.finishBodies.single, {'originalFileName': 'VID_1.mp4', 'size': largeLength, 'fields': _fields});
    expect(progress, orderedEquals([...progress]..sort()));
    expect(progress.last, largeLength);
  });

  test('resumes from the size a 409 probe reports', () async {
    const committed = 20 * _mib + 7;
    server.part.setRange(0, committed, largeBytes);
    server.size = committed;

    final response = await sendChunked();

    expect(response!.statusCode, 201);
    expect(server.putOffsets, [0, ...chunkOffsetsFrom(committed)]);
    expect(sha1.convert(server.part), sha1.convert(largeBytes));
  });

  test('resumes from the server size after a connection drops mid-chunk', () async {
    server.fault = (index, body) async {
      if (index != 2) {
        return null;
      }
      await body.take(3).drain<void>();
      throw http.ClientException('Connection reset');
    };

    final response = await sendChunked();

    expect(response!.statusCode, 201);
    final offsets = server.putOffsets;
    expect(offsets.take(4), [0, 0, 8 * _mib, 8 * _mib]);
    expect(offsets[4], greaterThan(8 * _mib));
    expect(offsets.skip(4), chunkOffsetsFrom(offsets[4]));
    expect(sha1.convert(server.part), sha1.convert(largeBytes));
  });

  test('resends from the size a 409 finish reports', () async {
    const kept = 80 * _mib + 1;
    server.fault = (index, _) async {
      if (index != 13) {
        return null;
      }
      server.size = kept;
      return _json(409, {'size': kept});
    };

    final response = await sendChunked();

    expect(response!.statusCode, 201);
    expect(server.putOffsets, [0, ...chunkOffsetsFrom(0), ...chunkOffsetsFrom(kept)]);
    expect(sha1.convert(server.part), sha1.convert(largeBytes));
  });

  test('retries a chunk after 423 and 5xx answers', () async {
    server.fault = (index, _) async => switch (index) {
      1 => _json(423, {}),
      2 => _json(503, {}),
      3 => _json(500, {}),
      _ => null,
    };

    final response = await sendChunked();

    expect(response!.statusCode, 201);
    expect(server.putOffsets, [0, 0, 0, 0, ...chunkOffsetsFrom(0)]);
    expect(sha1.convert(server.part), sha1.convert(largeBytes));
  });

  test('gives up after 5 retries and returns the last error', () async {
    server.fault = (index, _) async => index == 0 ? null : _json(503, {'message': 'busy'});

    final result = await sendChunked();

    expect(result!.statusCode, 503);
    expect(await result.stream.bytesToString(), '{"message":"busy"}');
    expect(server.putOffsets, [0, 0, 0, 0, 0, 0, 0]);
  });

  test('gives up after 5 retries of a network error', () async {
    server.fault = (index, _) async => index == 0 ? null : throw http.ClientException('Connection refused');

    await expectLater(sendChunked(), throwsA(isA<http.ClientException>()));
    expect(server.putOffsets, [0, 0, 0, 0, 0, 0, 0]);
  });

  for (final (status, body) in [
    (201, {'id': 'remote-2', 'status': 'created'}),
    (200, {'id': 'remote-2', 'status': 'duplicate'}),
  ]) {
    test('repeats finish while it answers 202, then returns $status', () async {
      server.finishReplies.addAll([
        _json(202, {'status': 'processing'}),
        _json(202, {'status': 'processing'}),
        _json(status, body),
      ]);

      final response = await sendChunked();

      expect(response!.statusCode, status);
      expect(jsonDecode(await response.stream.bytesToString()), body);
      expect(server.finishBodies, hasLength(3));
    });
  }

  test('falls back to one POST /assets when the server has no chunked route', () async {
    server.hasRoute = false;

    final result = await upload(large);

    expect(result.remoteAssetId, 'single-1');
    expect(server.seen.map((s) => (s.method, s.path)), [
      ('PUT', '/api/chunked-upload/$expectedId'),
      ('POST', '/api/assets'),
    ]);
    expect(server.seen.last.bodyLength, greaterThan(largeLength));
  });

  test('files of 90 MiB or less never use the chunked route', () async {
    final limit = File('${dir.path}/limit.mp4');
    (limit.openSync(mode: FileMode.write)..truncateSync(kChunkedUploadMinBytes)).closeSync();

    final result = await upload(limit);

    expect(result.remoteAssetId, 'single-1');
    expect(server.seen.map((s) => (s.method, s.path)), [('POST', '/api/assets')]);
  });

  test('a cancel during a chunk ends the upload as cancelled', () async {
    final cancelToken = Completer<void>();
    server.fault = (index, body) async {
      if (index != 2) {
        return null;
      }
      cancelToken.complete();
      throw http.RequestAbortedException();
    };

    final result = await upload(large, cancelToken: cancelToken);

    expect(result.isCancelled, isTrue);
    expect(server.seen, hasLength(3));
  });

  test('a cancel during a retry wait ends the upload without waiting', () async {
    final cancelToken = Completer<void>();
    server.fault = (index, _) async {
      if (index != 1) {
        return null;
      }
      Timer(Duration.zero, cancelToken.complete);
      return _json(503, {});
    };

    await expectLater(
      sendChunked(cancelToken: cancelToken, retryDelay: const Duration(hours: 1)),
      throwsA(isA<http.RequestAbortedException>()),
    );
    expect(server.seen, hasLength(2));
  });
}
