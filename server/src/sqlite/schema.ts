import type { DatabaseSync } from 'node:sqlite';

export type ColumnKind = 'string' | 'number' | 'boolean' | 'date' | 'buffer' | 'json' | 'array' | 'vector';

function upgradeV1(db: DatabaseSync) {
  const changed = ['album', 'asset_video', 'auth_challenge', 'session_sync_checkpoint'];
  const statements = initialSchema.split(';').map((sql) => sql.trim());
  for (const table of changed) {
    const fields = db.prepare(`PRAGMA table_info("${table}")`).all().map(({ name }) => `"${name}"`).join(', ');
    db.exec(`CREATE TEMP TABLE old_rows AS SELECT * FROM "${table}"; DROP TABLE "${table}"`);
    db.exec(statements.find((sql) => sql.startsWith(`CREATE TABLE "${table}" (`))!);
    const video = table === 'asset_video';
    db.exec(`INSERT INTO "${table}" (${fields}${video ? ', timeBaseNum, isFragmented' : ''})
      SELECT ${fields}${video ? ", 1, formatLongName = 'QuickTime / MOV' AND frameCount = 0" : ''} FROM old_rows;
      DROP TABLE old_rows`);
  }
  db.exec('DROP INDEX asset_originalPath_libraryId_idx');
  db.exec(`
    INSERT INTO system_metadata (key, value)
      SELECT 'setup', '{"isComplete":true}' WHERE EXISTS (SELECT 1 FROM user)
      ON CONFLICT (key) DO NOTHING;
    INSERT INTO system_metadata (key, value)
      SELECT 'system-config', '{"machineLearning":{"clip":{"modelName":"ViT-B-32__openai"}}}'
      WHERE EXISTS (SELECT 1 FROM user)
      ON CONFLICT (key) DO UPDATE SET value = json_set(value, '$.machineLearning.clip.modelName', 'ViT-B-32__openai')
      WHERE json_extract(value, '$.machineLearning.clip.modelName') IS NULL;
    UPDATE system_metadata SET value = json_remove(value, '$.backup.beta') WHERE key = 'system-config';
    UPDATE api_key SET permissions = (
      SELECT json_group_array(value) FROM json_each(permissions) WHERE value <> 'asset.replace'
    ) WHERE EXISTS (SELECT 1 FROM json_each(permissions) WHERE value = 'asset.replace');
  `);
  for (const statement of statements) {
    if (
      statement.startsWith('CREATE TABLE "asset_upload"') ||
      statement.startsWith('CREATE INDEX "asset_libraryId_originalPath_idx"') ||
      (/^CREATE (UNIQUE )?INDEX /.test(statement) &&
        [...changed, 'asset_upload'].some((table) => statement.includes(` ON "${table}" `)))
    ) {
      db.exec(statement);
    }
  }
}

export function initializeSchema(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA recursive_triggers = ON');
  db.exec('BEGIN IMMEDIATE');
  try {
    const version = db.prepare('PRAGMA user_version').get()!.user_version;
    if (version === 0) {
      db.exec(initialSchema);
    } else if (version === 1) {
      upgradeV1(db);
    } else if (version !== 2) {
      throw new Error(`Unsupported Immich SQLite schema version ${version}`);
    }
    if (version !== 2) {
      for (const table of updatedTables) {
        const condition =
          table === 'asset_face'
            ? 'AND (OLD.ownerId, OLD.assetVisibility, OLD.assetDeletedAt) IS (NEW.ownerId, NEW.assetVisibility, NEW.assetDeletedAt)'
            : '';
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS "${table}_updatedAt" AFTER UPDATE ON "${table}"
          WHEN OLD.updateId IS NEW.updateId ${condition}
          BEGIN
            UPDATE "${table}" SET updatedAt = now(), updateId = immich_uuid_v7() WHERE rowid = NEW.rowid;
          END;
        `);
      }
      db.exec(triggers.replaceAll('CREATE TRIGGER ', 'CREATE TRIGGER IF NOT EXISTS '));
      if (db.prepare('PRAGMA foreign_key_check').get()) {
        throw new Error('Foreign key violation during SQLite migration');
      }
      db.exec('PRAGMA user_version = 2');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

const triggers = `
CREATE TRIGGER asset_face_set_asset_state AFTER INSERT ON asset_face
BEGIN
  UPDATE asset_face SET (ownerId, assetVisibility, assetDeletedAt) =
    (SELECT ownerId, visibility, deletedAt FROM asset WHERE id = NEW.assetId)
    WHERE id = NEW.id;
END;

CREATE TRIGGER asset_face_update_asset_state AFTER UPDATE OF ownerId, visibility, deletedAt ON asset
WHEN (OLD.ownerId, OLD.visibility, OLD.deletedAt) IS NOT (NEW.ownerId, NEW.visibility, NEW.deletedAt)
BEGIN
  UPDATE asset_face SET ownerId = NEW.ownerId, assetVisibility = NEW.visibility, assetDeletedAt = NEW.deletedAt
    WHERE assetId = NEW.id;
END;

CREATE TRIGGER asset_edit_insert AFTER INSERT ON asset_edit
BEGIN
  UPDATE asset SET isEdited = 1 WHERE id = NEW.assetId AND NOT isEdited;
END;

CREATE TRIGGER asset_edit_delete AFTER DELETE ON asset_edit
WHEN EXISTS (SELECT 1 FROM asset WHERE id = OLD.assetId)
BEGIN
  INSERT INTO asset_edit_audit (editId, assetId) VALUES (OLD.id, OLD.assetId);
  UPDATE asset SET isEdited = 0 WHERE id = OLD.assetId AND isEdited
    AND NOT EXISTS (SELECT 1 FROM asset_edit WHERE assetId = OLD.assetId);
END;

CREATE TRIGGER album_user_after_insert AFTER INSERT ON album_user
WHEN NEW.role <> 'owner'
BEGIN
  UPDATE album SET updatedAt = now(), updateId = immich_uuid_v7() WHERE id = NEW.albumId;
END;

CREATE TRIGGER album_user_delete AFTER DELETE ON album_user
BEGIN
  INSERT INTO album_audit (albumId, userId) VALUES (OLD.albumId, OLD.userId);
  INSERT INTO album_user_audit (albumId, userId)
    SELECT OLD.albumId, OLD.userId
    WHERE EXISTS (SELECT 1 FROM album WHERE id = OLD.albumId)
      AND EXISTS (SELECT 1 FROM user WHERE id = OLD.userId);
  DELETE FROM album WHERE id = OLD.albumId
    AND NOT EXISTS (SELECT 1 FROM album_user WHERE albumId = OLD.albumId AND role = 'owner');
END;

CREATE TRIGGER person_user_after_insert AFTER INSERT ON person_user
BEGIN
  INSERT INTO person (ownerId, personGroupId, name, birthDate)
    SELECT NEW.sharedWithId, NEW.personGroupId, name, birthDate FROM person
    WHERE ownerId = NEW.sharedById AND personGroupId = NEW.personGroupId
  ON CONFLICT (ownerId, personGroupId) DO UPDATE SET
    name = CASE WHEN person.name = '' THEN excluded.name ELSE person.name END,
    birthDate = coalesce(person.birthDate, excluded.birthDate)
  WHERE (person.name = '' AND excluded.name <> '')
    OR (person.birthDate IS NULL AND excluded.birthDate IS NOT NULL);
END;

CREATE TRIGGER person_delete AFTER DELETE ON person
BEGIN
  DELETE FROM person_user WHERE personGroupId = OLD.personGroupId AND sharedWithId = OLD.ownerId;
  INSERT INTO person_audit (personGroupId, ownerId) VALUES (OLD.personGroupId, OLD.ownerId);
END;

CREATE TRIGGER person_group_delete_audit AFTER DELETE ON person_group
WHEN EXISTS (SELECT 1 FROM cluster_group WHERE id = OLD.clusterGroupId)
BEGIN
  INSERT INTO person_group_audit (personGroupId, clusterGroupId) VALUES (OLD.id, OLD.clusterGroupId);
END;

CREATE TRIGGER user_delete_audit AFTER DELETE ON user
BEGIN
  INSERT INTO user_audit (userId) VALUES (OLD.id);
END;

CREATE TRIGGER user_metadata_delete_audit AFTER DELETE ON user_metadata
WHEN EXISTS (SELECT 1 FROM user WHERE id = OLD.userId)
BEGIN
  INSERT INTO user_metadata_audit (userId, key) VALUES (OLD.userId, OLD.key);
END;

CREATE TRIGGER partner_delete_audit AFTER DELETE ON partner
WHEN EXISTS (SELECT 1 FROM user WHERE id = OLD.sharedById)
  AND EXISTS (SELECT 1 FROM user WHERE id = OLD.sharedWithId)
BEGIN
  INSERT INTO partner_audit (sharedById, sharedWithId) VALUES (OLD.sharedById, OLD.sharedWithId);
END;

CREATE TRIGGER asset_delete_audit AFTER DELETE ON asset
WHEN EXISTS (SELECT 1 FROM user WHERE id = OLD.ownerId)
  AND (OLD.libraryId IS NULL OR EXISTS (SELECT 1 FROM library WHERE id = OLD.libraryId))
BEGIN
  INSERT INTO asset_audit (assetId, ownerId) VALUES (OLD.id, OLD.ownerId);
END;

CREATE TRIGGER asset_metadata_delete_audit AFTER DELETE ON asset_metadata
WHEN EXISTS (SELECT 1 FROM asset WHERE id = OLD.assetId)
BEGIN
  INSERT INTO asset_metadata_audit (assetId, key) VALUES (OLD.assetId, OLD.key);
END;

CREATE TRIGGER asset_face_delete_audit AFTER DELETE ON asset_face
WHEN EXISTS (SELECT 1 FROM asset WHERE id = OLD.assetId)
BEGIN
  INSERT INTO asset_face_audit (assetFaceId, assetId) VALUES (OLD.id, OLD.assetId);
END;

CREATE TRIGGER asset_ocr_delete_audit AFTER DELETE ON asset_ocr
WHEN EXISTS (SELECT 1 FROM asset WHERE id = OLD.assetId)
BEGIN
  INSERT INTO asset_ocr_audit (assetId) VALUES (OLD.assetId);
END;

CREATE TRIGGER album_asset_delete_audit AFTER DELETE ON album_asset
WHEN EXISTS (SELECT 1 FROM album WHERE id = OLD.albumId)
BEGIN
  INSERT INTO album_asset_audit (albumId, assetId) VALUES (OLD.albumId, OLD.assetId);
END;

CREATE TRIGGER memory_asset_delete_audit AFTER DELETE ON memory_asset
WHEN EXISTS (SELECT 1 FROM memory WHERE id = OLD.memoriesId)
BEGIN
  INSERT INTO memory_asset_audit (memoryId, assetId) VALUES (OLD.memoriesId, OLD.assetId);
END;

CREATE TRIGGER memory_delete_audit AFTER DELETE ON memory
WHEN EXISTS (SELECT 1 FROM user WHERE id = OLD.ownerId)
BEGIN
  INSERT INTO memory_audit (memoryId, userId) VALUES (OLD.id, OLD.ownerId);
END;

CREATE TRIGGER stack_delete_audit AFTER DELETE ON stack
WHEN EXISTS (SELECT 1 FROM user WHERE id = OLD.ownerId)
BEGIN
  INSERT INTO stack_audit (stackId, userId) VALUES (OLD.id, OLD.ownerId);
END;
`;

export const columnTypes: Record<string, Record<string, ColumnKind>> = {
  activity: {
    id: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    albumId: 'string',
    userId: 'string',
    assetId: 'string',
    comment: 'string',
    isLiked: 'boolean',
    updateId: 'string',
  },
  album: {
    id: 'string',
    albumName: 'string',
    createdAt: 'date',
    albumThumbnailAssetId: 'string',
    updatedAt: 'date',
    description: 'string',
    deletedAt: 'date',
    isActivityEnabled: 'boolean',
    isPinned: 'boolean',
    order: 'string',
    updateId: 'string',
  },
  album_asset: { albumId: 'string', assetId: 'string', createdAt: 'date', updatedAt: 'date', updateId: 'string' },
  album_asset_audit: { id: 'string', albumId: 'string', assetId: 'string', deletedAt: 'date' },
  album_audit: { id: 'string', albumId: 'string', userId: 'string', deletedAt: 'date' },
  album_user: {
    albumId: 'string',
    userId: 'string',
    role: 'string',
    createId: 'string',
    createdAt: 'date',
    updateId: 'string',
    updatedAt: 'date',
  },
  album_user_audit: { id: 'string', albumId: 'string', userId: 'string', deletedAt: 'date' },
  api_key: {
    id: 'string',
    name: 'string',
    key: 'buffer',
    userId: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    permissions: 'array',
    updateId: 'string',
  },
  asset: {
    id: 'string',
    ownerId: 'string',
    type: 'string',
    originalPath: 'string',
    fileCreatedAt: 'date',
    fileModifiedAt: 'date',
    isFavorite: 'boolean',
    duration: 'number',
    checksum: 'buffer',
    checksumAlgorithm: 'string',
    livePhotoVideoId: 'string',
    updatedAt: 'date',
    createdAt: 'date',
    originalFileName: 'string',
    thumbhash: 'buffer',
    isOffline: 'boolean',
    libraryId: 'string',
    isExternal: 'boolean',
    deletedAt: 'date',
    localDateTime: 'date',
    stackId: 'string',
    duplicateId: 'string',
    status: 'string',
    updateId: 'string',
    visibility: 'string',
    width: 'number',
    height: 'number',
    isEdited: 'boolean',
  },
  asset_audio: { assetId: 'string', bitrate: 'number', index: 'number', profile: 'number', codecName: 'string' },
  asset_audit: { id: 'string', assetId: 'string', ownerId: 'string', deletedAt: 'date' },
  asset_edit: {
    id: 'string',
    assetId: 'string',
    action: 'string',
    parameters: 'json',
    sequence: 'number',
    updatedAt: 'date',
    updateId: 'string',
  },
  asset_edit_audit: { id: 'string', editId: 'string', assetId: 'string', deletedAt: 'date' },
  asset_exif: {
    assetId: 'string',
    make: 'string',
    model: 'string',
    exifImageWidth: 'number',
    exifImageHeight: 'number',
    fileSizeInByte: 'number',
    orientation: 'string',
    dateTimeOriginal: 'date',
    modifyDate: 'date',
    lensModel: 'string',
    fNumber: 'number',
    focalLength: 'number',
    iso: 'number',
    latitude: 'number',
    longitude: 'number',
    city: 'string',
    state: 'string',
    country: 'string',
    description: 'string',
    fps: 'number',
    exposureTime: 'string',
    livePhotoCID: 'string',
    timeZone: 'string',
    projectionType: 'string',
    profileDescription: 'string',
    colorspace: 'string',
    bitsPerSample: 'number',
    autoStackId: 'string',
    rating: 'number',
    tags: 'array',
    updatedAt: 'date',
    updateId: 'string',
    lockedProperties: 'array',
  },
  asset_face: {
    id: 'string',
    assetId: 'string',
    personGroupId: 'string',
    imageWidth: 'number',
    imageHeight: 'number',
    boundingBoxX1: 'number',
    boundingBoxY1: 'number',
    boundingBoxX2: 'number',
    boundingBoxY2: 'number',
    sourceType: 'string',
    deletedAt: 'date',
    updatedAt: 'date',
    updateId: 'string',
    isVisible: 'boolean',
    ownerId: 'string',
    assetVisibility: 'string',
    assetDeletedAt: 'date',
  },
  asset_face_audit: { id: 'string', assetFaceId: 'string', assetId: 'string', deletedAt: 'date' },
  asset_file: {
    id: 'string',
    assetId: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    type: 'string',
    path: 'string',
    updateId: 'string',
    isEdited: 'boolean',
    isProgressive: 'boolean',
    isTransparent: 'boolean',
  },
  asset_job_status: {
    assetId: 'string',
    facesRecognizedAt: 'date',
    metadataExtractedAt: 'date',
    duplicatesDetectedAt: 'date',
    ocrAt: 'date',
  },
  asset_keyframe: {
    assetId: 'string',
    pts: 'array',
    accDuration: 'array',
    ownDuration: 'array',
    totalDuration: 'number',
    packetCount: 'number',
    outputFrames: 'number',
  },
  asset_metadata: { assetId: 'string', key: 'string', value: 'json', updateId: 'string', updatedAt: 'date' },
  asset_metadata_audit: { id: 'string', assetId: 'string', key: 'string', deletedAt: 'date' },
  asset_ocr: {
    id: 'string',
    assetId: 'string',
    x1: 'number',
    y1: 'number',
    x2: 'number',
    y2: 'number',
    x3: 'number',
    y3: 'number',
    x4: 'number',
    y4: 'number',
    boxScore: 'number',
    textScore: 'number',
    text: 'string',
    isVisible: 'boolean',
    updatedAt: 'date',
    updateId: 'string',
  },
  asset_ocr_audit: { id: 'string', assetId: 'string', deletedAt: 'date' },
  asset_upload: {
    id: 'string',
    ownerId: 'string',
    sharedLinkId: 'string',
    livePhotoVideoId: 'string',
    size: 'number',
    fileCreatedAt: 'date',
    fileModifiedAt: 'date',
    createdAt: 'date',
    visibility: 'string',
    isFavorite: 'boolean',
    checksum: 'buffer',
    path: 'string',
    originalFileName: 'string',
    sidecarPath: 'string',
    iCloudId: 'string',
  },
  asset_video: {
    assetId: 'string',
    bitrate: 'number',
    frameCount: 'number',
    timeBase: 'number',
    timeBaseNum: 'number',
    index: 'number',
    profile: 'number',
    level: 'number',
    colorPrimaries: 'number',
    colorTransfer: 'number',
    colorMatrix: 'number',
    dvProfile: 'number',
    dvLevel: 'number',
    dvBlSignalCompatibilityId: 'number',
    codecName: 'string',
    formatName: 'string',
    formatLongName: 'string',
    pixelFormat: 'string',
    isFragmented: 'boolean',
  },
  auth_challenge: {
    id: 'string',
    type: 'string',
    challenge: 'string',
    userId: 'string',
    codeChallenge: 'string',
    createdAt: 'date',
    expiresAt: 'date',
  },
  cluster_group: { id: 'string', name: 'string', createdAt: 'date', updatedAt: 'date', updateId: 'string' },
  cluster_group_request: { id: 'string', clusterGroupId: 'string', userId: 'string', createdAt: 'date' },
  face_search: { faceId: 'string', embedding: 'vector' },
  geodata_places: {
    id: 'number',
    name: 'string',
    longitude: 'number',
    latitude: 'number',
    countryCode: 'string',
    admin1Code: 'string',
    admin2Code: 'string',
    modificationDate: 'date',
    admin1Name: 'string',
    admin2Name: 'string',
    alternateNames: 'string',
  },
  integrity_report: {
    id: 'string',
    type: 'string',
    path: 'string',
    createdAt: 'date',
    assetId: 'string',
    fileAssetId: 'string',
  },
  library: {
    id: 'string',
    name: 'string',
    ownerId: 'string',
    importPaths: 'array',
    exclusionPatterns: 'array',
    createdAt: 'date',
    updatedAt: 'date',
    deletedAt: 'date',
    refreshedAt: 'date',
    updateId: 'string',
  },
  memory: {
    id: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    deletedAt: 'date',
    ownerId: 'string',
    type: 'string',
    data: 'json',
    isSaved: 'boolean',
    memoryAt: 'date',
    seenAt: 'date',
    showAt: 'date',
    hideAt: 'date',
    updateId: 'string',
  },
  memory_asset: { memoriesId: 'string', assetId: 'string', createdAt: 'date', updatedAt: 'date', updateId: 'string' },
  memory_asset_audit: { id: 'string', memoryId: 'string', assetId: 'string', deletedAt: 'date' },
  memory_audit: { id: 'string', memoryId: 'string', userId: 'string', deletedAt: 'date' },
  move_history: { id: 'string', entityId: 'string', pathType: 'string', oldPath: 'string', newPath: 'string' },
  naturalearth_countries: { id: 'number', admin: 'string', admin_a3: 'string', type: 'string', coordinates: 'string' },
  notification: {
    id: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    deletedAt: 'date',
    updateId: 'string',
    userId: 'string',
    level: 'string',
    type: 'string',
    data: 'json',
    title: 'string',
    description: 'string',
    readAt: 'date',
  },
  ocr_search: { assetId: 'string', text: 'string' },
  partner: {
    sharedById: 'string',
    sharedWithId: 'string',
    createdAt: 'date',
    createId: 'string',
    updatedAt: 'date',
    inTimeline: 'boolean',
    updateId: 'string',
  },
  partner_audit: { id: 'string', sharedById: 'string', sharedWithId: 'string', deletedAt: 'date' },
  passkey: {
    id: 'string',
    name: 'string',
    credentialId: 'string',
    publicKey: 'buffer',
    counter: 'number',
    transports: 'array',
    backedUp: 'boolean',
    deviceType: 'string',
    userId: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    usedAt: 'date',
    updateId: 'string',
  },
  person: {
    ownerId: 'string',
    personGroupId: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    name: 'string',
    thumbnailPath: 'string',
    isHidden: 'boolean',
    birthDate: 'date',
    faceAssetId: 'string',
    isFavorite: 'boolean',
    color: 'string',
    updateId: 'string',
  },
  person_audit: { id: 'string', personGroupId: 'string', ownerId: 'string', deletedAt: 'date' },
  person_group: {
    id: 'string',
    clusterGroupId: 'string',
    createdAt: 'date',
    createId: 'string',
    updatedAt: 'date',
    updateId: 'string',
  },
  person_group_audit: { id: 'string', personGroupId: 'string', clusterGroupId: 'string', deletedAt: 'date' },
  person_user: {
    personGroupId: 'string',
    sharedById: 'string',
    sharedWithId: 'string',
    role: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    updateId: 'string',
  },
  plugin: {
    id: 'string',
    enabled: 'boolean',
    name: 'string',
    version: 'string',
    title: 'string',
    description: 'string',
    author: 'string',
    wasmBytes: 'buffer',
    templates: 'json',
    sha256hash: 'buffer',
    createdAt: 'date',
    updatedAt: 'date',
  },
  plugin_method: {
    id: 'string',
    pluginId: 'string',
    name: 'string',
    title: 'string',
    description: 'string',
    types: 'array',
    hostFunctions: 'boolean',
    allowedHosts: 'array',
    schema: 'json',
    uiHints: 'array',
  },
  session: {
    id: 'string',
    token: 'buffer',
    createdAt: 'date',
    updatedAt: 'date',
    expiresAt: 'date',
    userId: 'string',
    parentId: 'string',
    deviceType: 'string',
    deviceOS: 'string',
    appVersion: 'string',
    updateId: 'string',
    isPendingSyncReset: 'boolean',
    pinExpiresAt: 'date',
    oauthSid: 'string',
    oauthBearerToken: 'string',
  },
  session_sync_checkpoint: {
    sessionId: 'string',
    type: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    ack: 'string',
    updateId: 'string',
    isPendingReset: 'boolean',
  },
  shared_link: {
    id: 'string',
    description: 'string',
    userId: 'string',
    key: 'buffer',
    type: 'string',
    createdAt: 'date',
    expiresAt: 'date',
    allowUpload: 'boolean',
    albumId: 'string',
    allowDownload: 'boolean',
    showExif: 'boolean',
    password: 'string',
    slug: 'string',
  },
  shared_link_asset: { assetId: 'string', sharedLinkId: 'string' },
  smart_search: { assetId: 'string', embedding: 'vector' },
  stack: {
    id: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    updateId: 'string',
    primaryAssetId: 'string',
    ownerId: 'string',
  },
  stack_audit: { id: 'string', stackId: 'string', userId: 'string', deletedAt: 'date' },
  system_metadata: { key: 'string', value: 'json' },
  tag: {
    id: 'string',
    userId: 'string',
    value: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    color: 'string',
    parentId: 'string',
    updateId: 'string',
  },
  tag_asset: { assetId: 'string', tagId: 'string' },
  tag_closure: { id_ancestor: 'string', id_descendant: 'string' },
  user: {
    id: 'string',
    email: 'string',
    password: 'string',
    pinCode: 'string',
    createdAt: 'date',
    profileImagePath: 'string',
    isAdmin: 'boolean',
    shouldChangePassword: 'boolean',
    avatarColor: 'string',
    deletedAt: 'date',
    oauthId: 'string',
    updatedAt: 'date',
    storageLabel: 'string',
    name: 'string',
    quotaSizeInBytes: 'number',
    quotaUsageInBytes: 'number',
    status: 'string',
    profileChangedAt: 'date',
    updateId: 'string',
    clusterGroupId: 'string',
  },
  user_audit: { id: 'string', userId: 'string', deletedAt: 'date' },
  user_metadata: { userId: 'string', key: 'string', value: 'json', updateId: 'string', updatedAt: 'date' },
  user_metadata_audit: { id: 'string', userId: 'string', key: 'string', deletedAt: 'date' },
  version_history: { id: 'string', createdAt: 'date', version: 'string' },
  video_stream_segment: { variantId: 'string', index: 'number', durationUs: 'number' },
  video_stream_session: { id: 'string', assetId: 'string', expiresAt: 'date', createdAt: 'date' },
  video_stream_variant: {
    id: 'string',
    sessionId: 'string',
    createdAt: 'date',
    bitrate: 'number',
    codec: 'string',
    resolution: 'number',
  },
  workflow: {
    id: 'string',
    ownerId: 'string',
    trigger: 'string',
    name: 'string',
    description: 'string',
    createdAt: 'date',
    updatedAt: 'date',
    updateId: 'string',
    enabled: 'boolean',
    logging: 'boolean',
  },
  workflow_log: {
    id: 'string',
    createdAt: 'date',
    workflowId: 'string',
    result: 'string',
    workflowStepId: 'string',
    triggerDataId: 'string',
    runId: 'string',
  },
  workflow_step: {
    id: 'string',
    enabled: 'boolean',
    workflowId: 'string',
    pluginMethodId: 'string',
    config: 'json',
    order: 'number',
  },
};
const updatedTables = [
  'activity',
  'album',
  'album_asset',
  'album_user',
  'api_key',
  'asset',
  'asset_edit',
  'asset_exif',
  'asset_face',
  'asset_file',
  'asset_metadata',
  'asset_ocr',
  'cluster_group',
  'library',
  'memory',
  'memory_asset',
  'notification',
  'partner',
  'passkey',
  'person',
  'person_group',
  'person_user',
  'session',
  'session_sync_checkpoint',
  'stack',
  'tag',
  'user',
  'user_metadata',
  'workflow',
];
const initialSchema = `
CREATE TABLE "activity" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "albumId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "assetId" TEXT,
  "comment" TEXT,
  "isLiked" INTEGER NOT NULL DEFAULT false CHECK ("isLiked" IN (0, 1)),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "activity_albumId_assetId_fkey" FOREIGN KEY ("albumId", "assetId") REFERENCES "album_asset" ("albumId", "assetId") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "activity_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES "album" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "activity_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "activity_like_check" CHECK ((comment IS NULL AND "isLiked" = true) OR (comment IS NOT NULL AND "isLiked" = false)),
  CONSTRAINT "activity_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "activity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "activity_albumId_assetId_idx" ON "activity" ("albumId", "assetId");
CREATE INDEX "activity_albumId_idx" ON "activity" ("albumId");
CREATE INDEX "activity_assetId_idx" ON "activity" ("assetId");
CREATE UNIQUE INDEX "activity_like_idx" ON "activity" ("assetId", "userId", "albumId") WHERE ("isLiked" = true);
CREATE INDEX "activity_updateId_idx" ON "activity" ("updateId");
CREATE INDEX "activity_userId_idx" ON "activity" ("userId");

CREATE TABLE "album" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "albumName" TEXT NOT NULL DEFAULT 'Untitled Album',
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "albumThumbnailAssetId" TEXT,
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "description" TEXT,
  "deletedAt" TEXT,
  "isActivityEnabled" INTEGER NOT NULL DEFAULT true CHECK ("isActivityEnabled" IN (0, 1)),
  "isPinned" INTEGER NOT NULL DEFAULT false CHECK ("isPinned" IN (0, 1)),
  "order" TEXT NOT NULL DEFAULT 'desc',
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "album_albumThumbnailAssetId_fkey" FOREIGN KEY ("albumThumbnailAssetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE SET NULL,
  CONSTRAINT "album_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "album_albumThumbnailAssetId_idx" ON "album" ("albumThumbnailAssetId");
CREATE INDEX "album_updateId_idx" ON "album" ("updateId");

CREATE TABLE "album_asset" (
  "albumId" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "album_asset_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES "album" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "album_asset_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "album_asset_pkey" PRIMARY KEY ("albumId", "assetId")
) STRICT;
CREATE INDEX "album_asset_albumId_idx" ON "album_asset" ("albumId");
CREATE INDEX "album_asset_assetId_idx" ON "album_asset" ("assetId");
CREATE INDEX "album_asset_updateId_idx" ON "album_asset" ("updateId");

CREATE TABLE "album_asset_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "albumId" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "album_asset_audit_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES "album" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "album_asset_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "album_asset_audit_albumId_idx" ON "album_asset_audit" ("albumId");
CREATE INDEX "album_asset_audit_assetId_idx" ON "album_asset_audit" ("assetId");
CREATE INDEX "album_asset_audit_deletedAt_idx" ON "album_asset_audit" ("deletedAt");

CREATE TABLE "album_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "albumId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "album_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "album_audit_albumId_idx" ON "album_audit" ("albumId");
CREATE INDEX "album_audit_deletedAt_idx" ON "album_audit" ("deletedAt");
CREATE INDEX "album_audit_userId_idx" ON "album_audit" ("userId");

CREATE TABLE "album_user" (
  "albumId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'editor' CHECK ("role" IN ('owner', 'editor', 'viewer')),
  "createId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "album_user_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES "album" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "album_user_pkey" PRIMARY KEY ("albumId", "userId"),
  CONSTRAINT "album_user_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "album_user_albumId_idx" ON "album_user" ("albumId");
CREATE INDEX "album_user_createId_idx" ON "album_user" ("createId");
CREATE UNIQUE INDEX "album_user_unique_owner" ON "album_user" ("albumId") WHERE role = 'owner';
CREATE INDEX "album_user_updateId_idx" ON "album_user" ("updateId");
CREATE INDEX "album_user_userId_idx" ON "album_user" ("userId");

CREATE TABLE "album_user_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "albumId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "album_user_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "album_user_audit_albumId_idx" ON "album_user_audit" ("albumId");
CREATE INDEX "album_user_audit_deletedAt_idx" ON "album_user_audit" ("deletedAt");
CREATE INDEX "album_user_audit_userId_idx" ON "album_user_audit" ("userId");

CREATE TABLE "api_key" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "name" TEXT NOT NULL,
  "key" BLOB NOT NULL,
  "userId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "permissions" TEXT NOT NULL CHECK ("permissions" IS NULL OR (json_valid("permissions") AND json_type("permissions") = 'array')),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "api_key_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "api_key_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "api_key_key_idx" ON "api_key" ("key");
CREATE INDEX "api_key_updateId_idx" ON "api_key" ("updateId");
CREATE INDEX "api_key_userId_idx" ON "api_key" ("userId");

CREATE TABLE "asset" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "ownerId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "originalPath" TEXT NOT NULL,
  "fileCreatedAt" TEXT NOT NULL,
  "fileModifiedAt" TEXT NOT NULL,
  "isFavorite" INTEGER NOT NULL DEFAULT false CHECK ("isFavorite" IN (0, 1)),
  "duration" INTEGER,
  "checksum" BLOB NOT NULL,
  "checksumAlgorithm" TEXT NOT NULL CHECK ("checksumAlgorithm" IN ('sha1', 'sha1-path')),
  "livePhotoVideoId" TEXT,
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "originalFileName" TEXT NOT NULL,
  "thumbhash" BLOB,
  "isOffline" INTEGER NOT NULL DEFAULT false CHECK ("isOffline" IN (0, 1)),
  "libraryId" TEXT,
  "isExternal" INTEGER NOT NULL DEFAULT false CHECK ("isExternal" IN (0, 1)),
  "deletedAt" TEXT,
  "localDateTime" TEXT NOT NULL,
  "stackId" TEXT,
  "duplicateId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'trashed', 'deleted')),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "visibility" TEXT NOT NULL DEFAULT 'timeline' CHECK ("visibility" IN ('archive', 'timeline', 'hidden', 'locked')),
  "width" INTEGER,
  "height" INTEGER,
  "isEdited" INTEGER NOT NULL DEFAULT false CHECK ("isEdited" IN (0, 1)),
  CONSTRAINT "asset_libraryId_fkey" FOREIGN KEY ("libraryId") REFERENCES "library" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_livePhotoVideoId_fkey" FOREIGN KEY ("livePhotoVideoId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE SET NULL,
  CONSTRAINT "asset_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "asset_stackId_fkey" FOREIGN KEY ("stackId") REFERENCES "stack" ("id") ON UPDATE CASCADE ON DELETE SET NULL
) STRICT;
CREATE UNIQUE INDEX "UQ_assets_owner_checksum" ON "asset" ("ownerId", "checksum") WHERE "libraryId" IS NULL;
CREATE INDEX "asset_checksum_idx" ON "asset" ("checksum");
CREATE INDEX "asset_createdAt_idx" ON "asset" ("createdAt");
CREATE INDEX "asset_duplicateId_idx" ON "asset" ("duplicateId");
CREATE INDEX "asset_fileCreatedAt_idx" ON "asset" ("fileCreatedAt");
CREATE INDEX "asset_id_stackId_idx" ON "asset" ("id", "stackId");
CREATE INDEX "asset_id_timeline_notDeleted_idx" ON "asset" ("id") WHERE visibility = 'timeline' AND "deletedAt" IS NULL;
CREATE INDEX "asset_libraryId_idx" ON "asset" ("libraryId");
CREATE INDEX "asset_libraryId_originalPath_idx" ON "asset" ("libraryId", "originalPath", "id", "isOffline", "isExternal", "status", "fileModifiedAt");
CREATE INDEX "asset_livePhotoVideoId_idx" ON "asset" ("livePhotoVideoId");
CREATE INDEX "asset_localDateTime_idx" ON "asset" (date("localDateTime"));
CREATE INDEX "asset_localDateTime_month_idx" ON "asset" (strftime('%Y-%m', "localDateTime"));
CREATE INDEX "asset_originalFileName_idx" ON "asset" ("originalFileName");
CREATE INDEX "asset_originalFilename_trigram_idx" ON "asset" (originalFileName COLLATE NOCASE);
CREATE INDEX "asset_ownerId_idx" ON "asset" ("ownerId");
CREATE UNIQUE INDEX "asset_ownerId_libraryId_checksum_idx" ON "asset" ("ownerId", "libraryId", "checksum") WHERE "libraryId" IS NOT NULL;
CREATE INDEX "asset_ownerId_updateId_idx" ON "asset" ("ownerId", "updateId");
CREATE INDEX "asset_stackId_idx" ON "asset" ("stackId");
CREATE INDEX "asset_updateId_idx" ON "asset" ("updateId");

CREATE TABLE "asset_audio" (
  "assetId" TEXT NOT NULL,
  "bitrate" INTEGER NOT NULL,
  "index" INTEGER NOT NULL,
  "profile" INTEGER,
  "codecName" TEXT NOT NULL,
  CONSTRAINT "asset_audio_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "asset_audio_pkey" PRIMARY KEY ("assetId")
) STRICT;

CREATE TABLE "asset_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "assetId" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "asset_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "asset_audit_assetId_idx" ON "asset_audit" ("assetId");
CREATE INDEX "asset_audit_deletedAt_idx" ON "asset_audit" ("deletedAt");
CREATE INDEX "asset_audit_ownerId_idx" ON "asset_audit" ("ownerId");

CREATE TABLE "asset_edit" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "assetId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "parameters" TEXT NOT NULL CHECK ("parameters" IS NULL OR (json_valid("parameters"))),
  "sequence" INTEGER NOT NULL,
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "asset_edit_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_edit_assetId_sequence_uq" UNIQUE ("assetId", "sequence"),
  CONSTRAINT "asset_edit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "asset_edit_assetId_idx" ON "asset_edit" ("assetId");
CREATE INDEX "asset_edit_updateId_idx" ON "asset_edit" ("updateId");

CREATE TABLE "asset_edit_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "editId" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "asset_edit_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "asset_edit_audit_assetId_idx" ON "asset_edit_audit" ("assetId");
CREATE INDEX "asset_edit_audit_deletedAt_idx" ON "asset_edit_audit" ("deletedAt");

CREATE TABLE "asset_exif" (
  "assetId" TEXT NOT NULL,
  "make" TEXT,
  "model" TEXT,
  "exifImageWidth" INTEGER,
  "exifImageHeight" INTEGER,
  "fileSizeInByte" INTEGER,
  "orientation" TEXT,
  "dateTimeOriginal" TEXT,
  "modifyDate" TEXT,
  "lensModel" TEXT,
  "fNumber" REAL,
  "focalLength" REAL,
  "iso" INTEGER,
  "latitude" REAL,
  "longitude" REAL,
  "city" TEXT,
  "state" TEXT,
  "country" TEXT,
  "description" TEXT NOT NULL DEFAULT '',
  "fps" REAL,
  "exposureTime" TEXT,
  "livePhotoCID" TEXT,
  "timeZone" TEXT,
  "projectionType" TEXT,
  "profileDescription" TEXT,
  "colorspace" TEXT,
  "bitsPerSample" INTEGER,
  "autoStackId" TEXT,
  "rating" INTEGER,
  "tags" TEXT CHECK ("tags" IS NULL OR (json_valid("tags") AND json_type("tags") = 'array')),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "lockedProperties" TEXT CHECK ("lockedProperties" IS NULL OR (json_valid("lockedProperties") AND json_type("lockedProperties") = 'array')),
  CONSTRAINT "asset_exif_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "asset_exif_pkey" PRIMARY KEY ("assetId")
) STRICT;
CREATE INDEX "IDX_asset_exif_gist_earthcoord" ON "asset_exif" ("latitude", "longitude");
CREATE INDEX "asset_exif_autoStackId_idx" ON "asset_exif" ("autoStackId");
CREATE INDEX "asset_exif_city_idx" ON "asset_exif" ("city");
CREATE INDEX "asset_exif_livePhotoCID_idx" ON "asset_exif" ("livePhotoCID");
CREATE INDEX "asset_exif_updateId_idx" ON "asset_exif" ("updateId");

CREATE TABLE "asset_face" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "assetId" TEXT NOT NULL,
  "personGroupId" TEXT,
  "imageWidth" INTEGER NOT NULL DEFAULT 0,
  "imageHeight" INTEGER NOT NULL DEFAULT 0,
  "boundingBoxX1" INTEGER NOT NULL DEFAULT 0,
  "boundingBoxY1" INTEGER NOT NULL DEFAULT 0,
  "boundingBoxX2" INTEGER NOT NULL DEFAULT 0,
  "boundingBoxY2" INTEGER NOT NULL DEFAULT 0,
  "sourceType" TEXT NOT NULL DEFAULT 'machine-learning' CHECK ("sourceType" IN ('machine-learning', 'exif', 'manual')),
  "deletedAt" TEXT,
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "isVisible" INTEGER NOT NULL DEFAULT true CHECK ("isVisible" IN (0, 1)),
  "ownerId" TEXT NOT NULL DEFAULT '',
  "assetVisibility" TEXT NOT NULL DEFAULT 'timeline' CHECK ("assetVisibility" IN ('archive', 'timeline', 'hidden', 'locked')),
  "assetDeletedAt" TEXT,
  CONSTRAINT "asset_face_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_face_personGroupId_fkey" FOREIGN KEY ("personGroupId") REFERENCES "person_group" ("id") ON UPDATE CASCADE ON DELETE SET NULL,
  CONSTRAINT "asset_face_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "asset_face_assetId_personGroupId_idx" ON "asset_face" ("assetId", "personGroupId");
CREATE INDEX "asset_face_personGroupId_assetId_idx" ON "asset_face" ("personGroupId", "assetId");
CREATE INDEX "asset_face_personGroupId_assetId_notDeleted_isVisible_idx" ON "asset_face" ("personGroupId", "assetId") WHERE "deletedAt" IS NULL AND "isVisible" IS TRUE;
CREATE INDEX "asset_face_personGroupId_ownerId_assetId_timeline_idx" ON "asset_face" ("personGroupId", "ownerId", "assetId") WHERE "deletedAt" IS NULL AND "isVisible" IS TRUE AND "assetVisibility" = 'timeline' AND "assetDeletedAt" IS NULL;
CREATE INDEX "asset_face_updateId_idx" ON "asset_face" ("updateId");

CREATE TABLE "asset_face_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "assetFaceId" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "asset_face_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "asset_face_audit_assetFaceId_idx" ON "asset_face_audit" ("assetFaceId");
CREATE INDEX "asset_face_audit_assetId_idx" ON "asset_face_audit" ("assetId");
CREATE INDEX "asset_face_audit_deletedAt_idx" ON "asset_face_audit" ("deletedAt");

CREATE TABLE "asset_file" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "assetId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "type" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "isEdited" INTEGER NOT NULL DEFAULT false CHECK ("isEdited" IN (0, 1)),
  "isProgressive" INTEGER NOT NULL DEFAULT false CHECK ("isProgressive" IN (0, 1)),
  "isTransparent" INTEGER NOT NULL DEFAULT false CHECK ("isTransparent" IN (0, 1)),
  CONSTRAINT "asset_file_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_file_assetId_type_isEdited_uq" UNIQUE ("assetId", "type", "isEdited"),
  CONSTRAINT "asset_file_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "asset_file_assetId_idx" ON "asset_file" ("assetId");
CREATE INDEX "asset_file_updateId_idx" ON "asset_file" ("updateId");

CREATE TABLE "asset_job_status" (
  "assetId" TEXT NOT NULL,
  "facesRecognizedAt" TEXT,
  "metadataExtractedAt" TEXT,
  "duplicatesDetectedAt" TEXT,
  "ocrAt" TEXT,
  CONSTRAINT "asset_job_status_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_job_status_pkey" PRIMARY KEY ("assetId")
) STRICT;

CREATE TABLE "asset_keyframe" (
  "assetId" TEXT NOT NULL,
  "pts" TEXT NOT NULL CHECK ("pts" IS NULL OR (json_valid("pts") AND json_type("pts") = 'array')),
  "accDuration" TEXT NOT NULL CHECK ("accDuration" IS NULL OR (json_valid("accDuration") AND json_type("accDuration") = 'array')),
  "ownDuration" TEXT NOT NULL CHECK ("ownDuration" IS NULL OR (json_valid("ownDuration") AND json_type("ownDuration") = 'array')),
  "totalDuration" INTEGER NOT NULL,
  "packetCount" INTEGER NOT NULL,
  "outputFrames" INTEGER NOT NULL,
  CONSTRAINT "asset_keyframe_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "asset_keyframe_pkey" PRIMARY KEY ("assetId")
) STRICT;

CREATE TABLE "asset_metadata" (
  "assetId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL CHECK ("value" IS NULL OR (json_valid("value"))),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "asset_metadata_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_metadata_pkey" PRIMARY KEY ("assetId", "key")
) STRICT;
CREATE INDEX "asset_metadata_updateId_idx" ON "asset_metadata" ("updateId");
CREATE INDEX "asset_metadata_updatedAt_idx" ON "asset_metadata" ("updatedAt");

CREATE TABLE "asset_metadata_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "assetId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "asset_metadata_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "asset_metadata_audit_assetId_idx" ON "asset_metadata_audit" ("assetId");
CREATE INDEX "asset_metadata_audit_deletedAt_idx" ON "asset_metadata_audit" ("deletedAt");
CREATE INDEX "asset_metadata_audit_key_idx" ON "asset_metadata_audit" ("key");

CREATE TABLE "asset_ocr" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "assetId" TEXT NOT NULL,
  "x1" REAL NOT NULL,
  "y1" REAL NOT NULL,
  "x2" REAL NOT NULL,
  "y2" REAL NOT NULL,
  "x3" REAL NOT NULL,
  "y3" REAL NOT NULL,
  "x4" REAL NOT NULL,
  "y4" REAL NOT NULL,
  "boxScore" REAL NOT NULL,
  "textScore" REAL NOT NULL,
  "text" TEXT NOT NULL,
  "isVisible" INTEGER NOT NULL DEFAULT true CHECK ("isVisible" IN (0, 1)),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "asset_ocr_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_ocr_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "asset_ocr_assetId_idx" ON "asset_ocr" ("assetId");
CREATE INDEX "asset_ocr_updateId_idx" ON "asset_ocr" ("updateId");

CREATE TABLE "asset_ocr_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "assetId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "asset_ocr_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "asset_ocr_audit_assetId_idx" ON "asset_ocr_audit" ("assetId");
CREATE INDEX "asset_ocr_audit_deletedAt_idx" ON "asset_ocr_audit" ("deletedAt");

CREATE TABLE "asset_upload" (
  "id" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "sharedLinkId" TEXT,
  "livePhotoVideoId" TEXT,
  "size" INTEGER NOT NULL,
  "fileCreatedAt" TEXT NOT NULL,
  "fileModifiedAt" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "visibility" TEXT NOT NULL DEFAULT 'timeline' CHECK ("visibility" IN ('archive', 'timeline', 'hidden', 'locked')),
  "isFavorite" INTEGER NOT NULL DEFAULT false CHECK ("isFavorite" IN (0, 1)),
  "checksum" BLOB NOT NULL,
  "path" TEXT NOT NULL,
  "originalFileName" TEXT NOT NULL,
  "sidecarPath" TEXT,
  "iCloudId" TEXT,
  CONSTRAINT "asset_upload_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_upload_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "asset_upload_sharedLinkId_fkey" FOREIGN KEY ("sharedLinkId") REFERENCES "shared_link" ("id") ON UPDATE CASCADE ON DELETE SET NULL
) STRICT;
CREATE UNIQUE INDEX "asset_upload_ownerId_checksum_idx" ON "asset_upload" ("ownerId", "checksum");
CREATE INDEX "asset_upload_sharedLinkId_idx" ON "asset_upload" ("sharedLinkId");

CREATE TABLE "asset_video" (
  "assetId" TEXT NOT NULL,
  "bitrate" INTEGER NOT NULL,
  "frameCount" INTEGER NOT NULL,
  "timeBase" INTEGER NOT NULL,
  "timeBaseNum" INTEGER NOT NULL,
  "index" INTEGER NOT NULL,
  "profile" INTEGER,
  "level" INTEGER,
  "colorPrimaries" INTEGER NOT NULL,
  "colorTransfer" INTEGER NOT NULL,
  "colorMatrix" INTEGER NOT NULL,
  "dvProfile" INTEGER,
  "dvLevel" INTEGER,
  "dvBlSignalCompatibilityId" INTEGER,
  "codecName" TEXT NOT NULL,
  "formatName" TEXT NOT NULL,
  "formatLongName" TEXT NOT NULL,
  "pixelFormat" TEXT NOT NULL,
  "isFragmented" INTEGER NOT NULL DEFAULT false CHECK ("isFragmented" IN (0, 1)),
  CONSTRAINT "asset_video_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "asset_video_pkey" PRIMARY KEY ("assetId")
) STRICT;

CREATE TABLE "auth_challenge" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "type" TEXT NOT NULL,
  "challenge" TEXT NOT NULL,
  "userId" TEXT,
  "codeChallenge" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "expiresAt" TEXT NOT NULL,
  CONSTRAINT "auth_challenge_challenge_uq" UNIQUE ("challenge"),
  CONSTRAINT "auth_challenge_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "auth_challenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "auth_challenge_userId_idx" ON "auth_challenge" ("userId");

CREATE TABLE "cluster_group" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "name" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "cluster_group_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "cluster_group_updateId_idx" ON "cluster_group" ("updateId");

CREATE TABLE "cluster_group_request" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "clusterGroupId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "cluster_group_request_clusterGroupId_fkey" FOREIGN KEY ("clusterGroupId") REFERENCES "cluster_group" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "cluster_group_request_clusterGroupId_userId_uq" UNIQUE ("clusterGroupId", "userId"),
  CONSTRAINT "cluster_group_request_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "cluster_group_request_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "cluster_group_request_clusterGroupId_idx" ON "cluster_group_request" ("clusterGroupId");
CREATE INDEX "cluster_group_request_userId_idx" ON "cluster_group_request" ("userId");

CREATE TABLE "face_search" (
  "faceId" TEXT NOT NULL,
  "embedding" TEXT NOT NULL CHECK ("embedding" IS NULL OR (json_valid("embedding") AND json_type("embedding") = 'array')),
  CONSTRAINT "face_search_faceId_fkey" FOREIGN KEY ("faceId") REFERENCES "asset_face" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "face_search_pkey" PRIMARY KEY ("faceId")
) STRICT;

CREATE TABLE "geodata_places" (
  "id" INTEGER NOT NULL,
  "name" TEXT NOT NULL CHECK (length("name") <= 200),
  "longitude" REAL NOT NULL,
  "latitude" REAL NOT NULL,
  "countryCode" TEXT NOT NULL CHECK (length("countryCode") <= 2),
  "admin1Code" TEXT CHECK (length("admin1Code") <= 20),
  "admin2Code" TEXT CHECK (length("admin2Code") <= 80),
  "modificationDate" TEXT NOT NULL,
  "admin1Name" TEXT,
  "admin2Name" TEXT,
  "alternateNames" TEXT,
  CONSTRAINT "geodata_places_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "IDX_geodata_gist_earthcoord" ON "geodata_places" ("latitude", "longitude");
CREATE INDEX "idx_geodata_places_admin1_name" ON "geodata_places" (admin1Name COLLATE NOCASE);
CREATE INDEX "idx_geodata_places_admin2_name" ON "geodata_places" (admin2Name COLLATE NOCASE);
CREATE INDEX "idx_geodata_places_alternate_names" ON "geodata_places" (alternateNames COLLATE NOCASE);
CREATE INDEX "idx_geodata_places_name" ON "geodata_places" (name COLLATE NOCASE);

CREATE TABLE "integrity_report" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "type" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "assetId" TEXT,
  "fileAssetId" TEXT,
  CONSTRAINT "integrity_report_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "integrity_report_fileAssetId_fkey" FOREIGN KEY ("fileAssetId") REFERENCES "asset_file" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "integrity_report_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "integrity_report_type_path_uq" UNIQUE ("type", "path")
) STRICT;
CREATE INDEX "integrity_report_assetId_idx" ON "integrity_report" ("assetId");
CREATE INDEX "integrity_report_fileAssetId_idx" ON "integrity_report" ("fileAssetId");

CREATE TABLE "library" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "name" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "importPaths" TEXT NOT NULL CHECK ("importPaths" IS NULL OR (json_valid("importPaths") AND json_type("importPaths") = 'array')),
  "exclusionPatterns" TEXT NOT NULL CHECK ("exclusionPatterns" IS NULL OR (json_valid("exclusionPatterns") AND json_type("exclusionPatterns") = 'array')),
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "deletedAt" TEXT,
  "refreshedAt" TEXT,
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "library_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "library_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "library_ownerId_idx" ON "library" ("ownerId");
CREATE INDEX "library_updateId_idx" ON "library" ("updateId");

CREATE TABLE "memory" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "deletedAt" TEXT,
  "ownerId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "data" TEXT NOT NULL CHECK ("data" IS NULL OR (json_valid("data"))),
  "isSaved" INTEGER NOT NULL DEFAULT false CHECK ("isSaved" IN (0, 1)),
  "memoryAt" TEXT NOT NULL,
  "seenAt" TEXT,
  "showAt" TEXT,
  "hideAt" TEXT,
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "memory_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "memory_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "memory_ownerId_idx" ON "memory" ("ownerId");
CREATE INDEX "memory_updateId_idx" ON "memory" ("updateId");

CREATE TABLE "memory_asset" (
  "memoriesId" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "memory_asset_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "memory_asset_memoriesId_fkey" FOREIGN KEY ("memoriesId") REFERENCES "memory" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "memory_asset_pkey" PRIMARY KEY ("memoriesId", "assetId")
) STRICT;
CREATE INDEX "memory_asset_assetId_idx" ON "memory_asset" ("assetId");
CREATE INDEX "memory_asset_memoriesId_idx" ON "memory_asset" ("memoriesId");
CREATE INDEX "memory_asset_updateId_idx" ON "memory_asset" ("updateId");

CREATE TABLE "memory_asset_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "memoryId" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "memory_asset_audit_memoryId_fkey" FOREIGN KEY ("memoryId") REFERENCES "memory" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "memory_asset_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "memory_asset_audit_assetId_idx" ON "memory_asset_audit" ("assetId");
CREATE INDEX "memory_asset_audit_deletedAt_idx" ON "memory_asset_audit" ("deletedAt");
CREATE INDEX "memory_asset_audit_memoryId_idx" ON "memory_asset_audit" ("memoryId");

CREATE TABLE "memory_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "memoryId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "memory_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "memory_audit_deletedAt_idx" ON "memory_audit" ("deletedAt");
CREATE INDEX "memory_audit_memoryId_idx" ON "memory_audit" ("memoryId");
CREATE INDEX "memory_audit_userId_idx" ON "memory_audit" ("userId");

CREATE TABLE "move_history" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "entityId" TEXT NOT NULL,
  "pathType" TEXT NOT NULL,
  "oldPath" TEXT NOT NULL,
  "newPath" TEXT NOT NULL,
  CONSTRAINT "UQ_entityId_pathType" UNIQUE ("entityId", "pathType"),
  CONSTRAINT "UQ_newPath" UNIQUE ("newPath"),
  CONSTRAINT "move_history_pkey" PRIMARY KEY ("id")
) STRICT;

CREATE TABLE "naturalearth_countries" (
  "id" INTEGER NOT NULL,
  "admin" TEXT NOT NULL CHECK (length("admin") <= 50),
  "admin_a3" TEXT NOT NULL CHECK (length("admin_a3") <= 3),
  "type" TEXT NOT NULL CHECK (length("type") <= 50),
  "coordinates" TEXT NOT NULL,
  CONSTRAINT "naturalearth_countries_pkey" PRIMARY KEY ("id")
) STRICT;

CREATE TABLE "notification" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "deletedAt" TEXT,
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "userId" TEXT,
  "level" TEXT NOT NULL DEFAULT 'info',
  "type" TEXT NOT NULL DEFAULT 'info',
  "data" TEXT CHECK ("data" IS NULL OR (json_valid("data"))),
  "title" TEXT NOT NULL,
  "description" TEXT,
  "readAt" TEXT,
  CONSTRAINT "notification_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "notification_updateId_idx" ON "notification" ("updateId");
CREATE INDEX "notification_userId_idx" ON "notification" ("userId");

CREATE TABLE "ocr_search" (
  "assetId" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  CONSTRAINT "ocr_search_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "ocr_search_pkey" PRIMARY KEY ("assetId")
) STRICT;
CREATE INDEX "idx_ocr_search_text" ON "ocr_search" (text COLLATE NOCASE);

CREATE TABLE "partner" (
  "sharedById" TEXT NOT NULL,
  "sharedWithId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "createId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "inTimeline" INTEGER NOT NULL DEFAULT false CHECK ("inTimeline" IN (0, 1)),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "partner_pkey" PRIMARY KEY ("sharedById", "sharedWithId"),
  CONSTRAINT "partner_sharedById_fkey" FOREIGN KEY ("sharedById") REFERENCES "user" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "partner_sharedWithId_fkey" FOREIGN KEY ("sharedWithId") REFERENCES "user" ("id") ON UPDATE NO ACTION ON DELETE CASCADE
) STRICT;
CREATE INDEX "partner_createId_idx" ON "partner" ("createId");
CREATE INDEX "partner_sharedWithId_idx" ON "partner" ("sharedWithId");
CREATE INDEX "partner_updateId_idx" ON "partner" ("updateId");

CREATE TABLE "partner_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "sharedById" TEXT NOT NULL,
  "sharedWithId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "partner_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "partner_audit_deletedAt_idx" ON "partner_audit" ("deletedAt");
CREATE INDEX "partner_audit_sharedById_idx" ON "partner_audit" ("sharedById");
CREATE INDEX "partner_audit_sharedWithId_idx" ON "partner_audit" ("sharedWithId");

CREATE TABLE "passkey" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "name" TEXT,
  "credentialId" TEXT NOT NULL,
  "publicKey" BLOB NOT NULL,
  "counter" INTEGER NOT NULL DEFAULT 0,
  "transports" TEXT NOT NULL CHECK ("transports" IS NULL OR (json_valid("transports") AND json_type("transports") = 'array')),
  "backedUp" INTEGER NOT NULL DEFAULT false CHECK ("backedUp" IN (0, 1)),
  "deviceType" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "usedAt" TEXT,
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "passkey_credentialId_uq" UNIQUE ("credentialId"),
  CONSTRAINT "passkey_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "passkey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "passkey_updateId_idx" ON "passkey" ("updateId");
CREATE INDEX "passkey_userId_idx" ON "passkey" ("userId");

CREATE TABLE "person" (
  "ownerId" TEXT NOT NULL,
  "personGroupId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "name" TEXT NOT NULL DEFAULT '',
  "thumbnailPath" TEXT NOT NULL DEFAULT '',
  "isHidden" INTEGER NOT NULL DEFAULT false CHECK ("isHidden" IN (0, 1)),
  "birthDate" TEXT,
  "faceAssetId" TEXT,
  "isFavorite" INTEGER NOT NULL DEFAULT false CHECK ("isFavorite" IN (0, 1)),
  "color" TEXT,
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "person_birthDate_chk" CHECK (date("birthDate") <= CURRENT_DATE),
  CONSTRAINT "person_faceAssetId_fkey" FOREIGN KEY ("faceAssetId") REFERENCES "asset_face" ("id") ON UPDATE NO ACTION ON DELETE SET NULL,
  CONSTRAINT "person_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "person_personGroupId_fkey" FOREIGN KEY ("personGroupId") REFERENCES "person_group" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "person_pkey" PRIMARY KEY ("ownerId", "personGroupId")
) STRICT;
CREATE INDEX "idx_person_name_trigram" ON "person" (name COLLATE NOCASE);
CREATE INDEX "person_faceAssetId_idx" ON "person" ("faceAssetId");
CREATE INDEX "person_personGroupId_idx" ON "person" ("personGroupId");
CREATE INDEX "person_updateId_idx" ON "person" ("updateId");

CREATE TABLE "person_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "personGroupId" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "person_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "person_audit_deletedAt_idx" ON "person_audit" ("deletedAt");
CREATE INDEX "person_audit_ownerId_idx" ON "person_audit" ("ownerId");
CREATE INDEX "person_audit_personGroupId_idx" ON "person_audit" ("personGroupId");

CREATE TABLE "person_group" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "clusterGroupId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "createId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "person_group_clusterGroupId_fkey" FOREIGN KEY ("clusterGroupId") REFERENCES "cluster_group" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "person_group_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "person_group_clusterGroupId_idx" ON "person_group" ("clusterGroupId");
CREATE INDEX "person_group_createId_idx" ON "person_group" ("createId");
CREATE INDEX "person_group_updateId_idx" ON "person_group" ("updateId");

CREATE TABLE "person_group_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "personGroupId" TEXT NOT NULL,
  "clusterGroupId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "person_group_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "person_group_audit_clusterGroupId_idx" ON "person_group_audit" ("clusterGroupId");
CREATE INDEX "person_group_audit_deletedAt_idx" ON "person_group_audit" ("deletedAt");
CREATE INDEX "person_group_audit_personGroupId_idx" ON "person_group_audit" ("personGroupId");

CREATE TABLE "person_user" (
  "personGroupId" TEXT NOT NULL,
  "sharedById" TEXT NOT NULL,
  "sharedWithId" TEXT NOT NULL,
  "role" TEXT NOT NULL CHECK ("role" IN ('read', 'write', 'admin')),
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "person_user_pkey" PRIMARY KEY ("personGroupId", "sharedById", "sharedWithId"),
  CONSTRAINT "person_user_sharedById_personGroupId_fkey" FOREIGN KEY ("sharedById", "personGroupId") REFERENCES "person" ("ownerId", "personGroupId") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "person_user_sharedBy_sharedWith_chk" CHECK ("sharedById" != "sharedWithId"),
  CONSTRAINT "person_user_sharedWithId_fkey" FOREIGN KEY ("sharedWithId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "person_user_sharedById_personGroupId_idx" ON "person_user" ("sharedById", "personGroupId");
CREATE INDEX "person_user_sharedWithId_idx" ON "person_user" ("sharedWithId");
CREATE INDEX "person_user_updateId_idx" ON "person_user" ("updateId");

CREATE TABLE "plugin" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "enabled" INTEGER NOT NULL DEFAULT true CHECK ("enabled" IN (0, 1)),
  "name" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "author" TEXT NOT NULL,
  "wasmBytes" BLOB NOT NULL,
  "templates" TEXT NOT NULL CHECK ("templates" IS NULL OR (json_valid("templates"))),
  "sha256hash" BLOB NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "plugin_name_uq" UNIQUE ("name"),
  CONSTRAINT "plugin_name_version_uq" UNIQUE ("name", "version"),
  CONSTRAINT "plugin_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "plugin_name_idx" ON "plugin" ("name");

CREATE TABLE "plugin_method" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "pluginId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "types" TEXT NOT NULL CHECK ("types" IS NULL OR (json_valid("types") AND json_type("types") = 'array')),
  "hostFunctions" INTEGER NOT NULL DEFAULT false CHECK ("hostFunctions" IN (0, 1)),
  "allowedHosts" TEXT NOT NULL DEFAULT '[]' CHECK ("allowedHosts" IS NULL OR (json_valid("allowedHosts") AND json_type("allowedHosts") = 'array')),
  "schema" TEXT CHECK ("schema" IS NULL OR (json_valid("schema"))),
  "uiHints" TEXT NOT NULL DEFAULT '[]' CHECK ("uiHints" IS NULL OR (json_valid("uiHints") AND json_type("uiHints") = 'array')),
  CONSTRAINT "plugin_method_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "plugin_method_pluginId_fkey" FOREIGN KEY ("pluginId") REFERENCES "plugin" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "plugin_method_pluginId_name_uq" UNIQUE ("pluginId", "name")
) STRICT;
CREATE INDEX "plugin_method_pluginId_idx" ON "plugin_method" ("pluginId");

CREATE TABLE "session" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "token" BLOB NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "expiresAt" TEXT,
  "userId" TEXT NOT NULL,
  "parentId" TEXT,
  "deviceType" TEXT NOT NULL DEFAULT '',
  "deviceOS" TEXT NOT NULL DEFAULT '',
  "appVersion" TEXT,
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "isPendingSyncReset" INTEGER NOT NULL DEFAULT false CHECK ("isPendingSyncReset" IN (0, 1)),
  "pinExpiresAt" TEXT,
  "oauthSid" TEXT,
  "oauthBearerToken" TEXT,
  CONSTRAINT "session_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "session" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "session_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "session_oauthSid_idx" ON "session" ("oauthSid");
CREATE INDEX "session_parentId_idx" ON "session" ("parentId");
CREATE INDEX "session_token_idx" ON "session" ("token");
CREATE INDEX "session_updateId_idx" ON "session" ("updateId");
CREATE INDEX "session_userId_idx" ON "session" ("userId");

CREATE TABLE "session_sync_checkpoint" (
  "sessionId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "ack" TEXT NOT NULL,
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "isPendingReset" INTEGER NOT NULL DEFAULT false CHECK ("isPendingReset" IN (0, 1)),
  CONSTRAINT "session_sync_checkpoint_pkey" PRIMARY KEY ("sessionId", "type"),
  CONSTRAINT "session_sync_checkpoint_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "session" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "session_sync_checkpoint_sessionId_idx" ON "session_sync_checkpoint" ("sessionId");
CREATE INDEX "session_sync_checkpoint_updateId_idx" ON "session_sync_checkpoint" ("updateId");

CREATE TABLE "shared_link" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "description" TEXT,
  "userId" TEXT NOT NULL,
  "key" BLOB NOT NULL,
  "type" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "expiresAt" TEXT,
  "allowUpload" INTEGER NOT NULL DEFAULT false CHECK ("allowUpload" IN (0, 1)),
  "albumId" TEXT,
  "allowDownload" INTEGER NOT NULL DEFAULT true CHECK ("allowDownload" IN (0, 1)),
  "showExif" INTEGER NOT NULL DEFAULT true CHECK ("showExif" IN (0, 1)),
  "password" TEXT,
  "slug" TEXT,
  CONSTRAINT "shared_link_albumId_fkey" FOREIGN KEY ("albumId") REFERENCES "album" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "shared_link_key_uq" UNIQUE ("key"),
  CONSTRAINT "shared_link_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "shared_link_slug_uq" UNIQUE ("slug"),
  CONSTRAINT "shared_link_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "shared_link_albumId_idx" ON "shared_link" ("albumId");
CREATE INDEX "shared_link_key_idx" ON "shared_link" ("key");
CREATE INDEX "shared_link_userId_idx" ON "shared_link" ("userId");

CREATE TABLE "shared_link_asset" (
  "assetId" TEXT NOT NULL,
  "sharedLinkId" TEXT NOT NULL,
  CONSTRAINT "shared_link_asset_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "shared_link_asset_pkey" PRIMARY KEY ("assetId", "sharedLinkId"),
  CONSTRAINT "shared_link_asset_sharedLinkId_fkey" FOREIGN KEY ("sharedLinkId") REFERENCES "shared_link" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "shared_link_asset_assetId_idx" ON "shared_link_asset" ("assetId");
CREATE INDEX "shared_link_asset_sharedLinkId_idx" ON "shared_link_asset" ("sharedLinkId");

CREATE TABLE "smart_search" (
  "assetId" TEXT NOT NULL,
  "embedding" TEXT NOT NULL CHECK ("embedding" IS NULL OR (json_valid("embedding") AND json_type("embedding") = 'array')),
  CONSTRAINT "smart_search_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "smart_search_pkey" PRIMARY KEY ("assetId")
) STRICT;

CREATE TABLE "stack" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "primaryAssetId" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  CONSTRAINT "stack_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "stack_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stack_primaryAssetId_fkey" FOREIGN KEY ("primaryAssetId") REFERENCES "asset" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT "stack_primaryAssetId_uq" UNIQUE ("primaryAssetId")
) STRICT;
CREATE INDEX "stack_ownerId_idx" ON "stack" ("ownerId");
CREATE INDEX "stack_primaryAssetId_idx" ON "stack" ("primaryAssetId");
CREATE INDEX "stack_updateId_idx" ON "stack" ("updateId");

CREATE TABLE "stack_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "stackId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "stack_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "stack_audit_deletedAt_idx" ON "stack_audit" ("deletedAt");

CREATE TABLE "system_metadata" (
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL CHECK ("value" IS NULL OR (json_valid("value"))),
  CONSTRAINT "system_metadata_pkey" PRIMARY KEY ("key")
) STRICT;

CREATE TABLE "tag" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "userId" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "color" TEXT,
  "parentId" TEXT,
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  CONSTRAINT "tag_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "tag" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "tag_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "tag_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "tag_userId_value_uq" UNIQUE ("userId", "value")
) STRICT;
CREATE INDEX "tag_parentId_idx" ON "tag" ("parentId");
CREATE INDEX "tag_updateId_idx" ON "tag" ("updateId");

CREATE TABLE "tag_asset" (
  "assetId" TEXT NOT NULL,
  "tagId" TEXT NOT NULL,
  CONSTRAINT "tag_asset_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "tag_asset_pkey" PRIMARY KEY ("assetId", "tagId"),
  CONSTRAINT "tag_asset_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "tag" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "tag_asset_assetId_idx" ON "tag_asset" ("assetId");
CREATE INDEX "tag_asset_assetId_tagId_idx" ON "tag_asset" ("assetId", "tagId");
CREATE INDEX "tag_asset_tagId_idx" ON "tag_asset" ("tagId");

CREATE TABLE "tag_closure" (
  "id_ancestor" TEXT NOT NULL,
  "id_descendant" TEXT NOT NULL,
  CONSTRAINT "tag_closure_id_ancestor_fkey" FOREIGN KEY ("id_ancestor") REFERENCES "tag" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "tag_closure_id_descendant_fkey" FOREIGN KEY ("id_descendant") REFERENCES "tag" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "tag_closure_pkey" PRIMARY KEY ("id_ancestor", "id_descendant")
) STRICT;
CREATE INDEX "tag_closure_id_ancestor_idx" ON "tag_closure" ("id_ancestor");
CREATE INDEX "tag_closure_id_descendant_idx" ON "tag_closure" ("id_descendant");

CREATE TABLE "user" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "email" TEXT NOT NULL,
  "password" TEXT,
  "pinCode" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "profileImagePath" TEXT NOT NULL DEFAULT '',
  "isAdmin" INTEGER NOT NULL DEFAULT false CHECK ("isAdmin" IN (0, 1)),
  "shouldChangePassword" INTEGER NOT NULL DEFAULT true CHECK ("shouldChangePassword" IN (0, 1)),
  "avatarColor" TEXT,
  "deletedAt" TEXT,
  "oauthId" TEXT,
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "storageLabel" TEXT,
  "name" TEXT NOT NULL DEFAULT '',
  "quotaSizeInBytes" INTEGER,
  "quotaUsageInBytes" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'active',
  "profileChangedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "clusterGroupId" TEXT NOT NULL,
  CONSTRAINT "user_clusterGroupId_fkey" FOREIGN KEY ("clusterGroupId") REFERENCES "cluster_group" ("id") ON UPDATE CASCADE ON DELETE NO ACTION,
  CONSTRAINT "user_email_uq" UNIQUE ("email"),
  CONSTRAINT "user_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "user_storageLabel_uq" UNIQUE ("storageLabel")
) STRICT;
CREATE INDEX "user_clusterGroupId_idx" ON "user" ("clusterGroupId");
CREATE INDEX "user_updateId_idx" ON "user" ("updateId");
CREATE INDEX "user_updatedAt_id_idx" ON "user" ("updatedAt", "id");

CREATE TABLE "user_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "userId" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "user_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "user_audit_deletedAt_idx" ON "user_audit" ("deletedAt");

CREATE TABLE "user_metadata" (
  "userId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL CHECK ("value" IS NULL OR (json_valid("value"))),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "user_metadata_pkey" PRIMARY KEY ("userId", "key"),
  CONSTRAINT "user_metadata_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "IDX_user_metadata_update_id" ON "user_metadata" ("updateId");
CREATE INDEX "IDX_user_metadata_updated_at" ON "user_metadata" ("updatedAt");

CREATE TABLE "user_metadata_audit" (
  "id" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "userId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "deletedAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "user_metadata_audit_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "IDX_user_metadata_audit_deleted_at" ON "user_metadata_audit" ("deletedAt");
CREATE INDEX "IDX_user_metadata_audit_key" ON "user_metadata_audit" ("key");
CREATE INDEX "IDX_user_metadata_audit_user_id" ON "user_metadata_audit" ("userId");

CREATE TABLE "version_history" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "version" TEXT NOT NULL,
  CONSTRAINT "version_history_pkey" PRIMARY KEY ("id")
) STRICT;

CREATE TABLE "video_stream_segment" (
  "variantId" TEXT NOT NULL,
  "index" INTEGER NOT NULL,
  "durationUs" INTEGER NOT NULL,
  CONSTRAINT "video_stream_segment_pkey" PRIMARY KEY ("variantId", "index"),
  CONSTRAINT "video_stream_segment_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "video_stream_variant" ("id") ON UPDATE NO ACTION ON DELETE CASCADE
) STRICT;

CREATE TABLE "video_stream_session" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "assetId" TEXT NOT NULL,
  "expiresAt" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  CONSTRAINT "video_stream_session_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "video_stream_session_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "video_stream_session_assetId_idx" ON "video_stream_session" ("assetId");
CREATE INDEX "video_stream_session_expiresAt_idx" ON "video_stream_session" ("expiresAt");

CREATE TABLE "video_stream_variant" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "sessionId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "bitrate" INTEGER NOT NULL,
  "codec" TEXT NOT NULL CHECK ("codec" IN ('av1', 'hevc', 'h264')),
  "resolution" INTEGER NOT NULL,
  CONSTRAINT "video_stream_variant_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "video_stream_variant_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "video_stream_session" ("id") ON UPDATE NO ACTION ON DELETE CASCADE
) STRICT;
CREATE UNIQUE INDEX "video_stream_variant_sessionId_bitrate_resolution_codec_idx" ON "video_stream_variant" ("sessionId", "bitrate", "resolution", "codec");

CREATE TABLE "workflow" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "ownerId" TEXT NOT NULL,
  "trigger" TEXT NOT NULL,
  "name" TEXT,
  "description" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "updatedAt" TEXT NOT NULL DEFAULT (now()),
  "updateId" TEXT NOT NULL DEFAULT (immich_uuid_v7()),
  "enabled" INTEGER NOT NULL DEFAULT true CHECK ("enabled" IN (0, 1)),
  "logging" INTEGER NOT NULL DEFAULT false CHECK ("logging" IN (0, 1)),
  CONSTRAINT "workflow_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "workflow_pkey" PRIMARY KEY ("id")
) STRICT;
CREATE INDEX "workflow_ownerId_idx" ON "workflow" ("ownerId");
CREATE INDEX "workflow_updateId_idx" ON "workflow" ("updateId");

CREATE TABLE "workflow_log" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "createdAt" TEXT NOT NULL DEFAULT (now()),
  "workflowId" TEXT NOT NULL,
  "result" TEXT NOT NULL,
  "workflowStepId" TEXT,
  "triggerDataId" TEXT,
  "runId" TEXT NOT NULL,
  CONSTRAINT "workflow_log_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workflow_log_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflow" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "workflow_log_workflowStepId_fkey" FOREIGN KEY ("workflowStepId") REFERENCES "workflow_step" ("id") ON UPDATE CASCADE ON DELETE SET NULL
) STRICT;
CREATE INDEX "workflow_log_workflowId_idx" ON "workflow_log" ("workflowId");
CREATE INDEX "workflow_log_workflowStepId_idx" ON "workflow_log" ("workflowStepId");

CREATE TABLE "workflow_step" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid()),
  "enabled" INTEGER NOT NULL DEFAULT true CHECK ("enabled" IN (0, 1)),
  "workflowId" TEXT NOT NULL,
  "pluginMethodId" TEXT NOT NULL,
  "config" TEXT CHECK ("config" IS NULL OR (json_valid("config"))),
  "order" INTEGER NOT NULL,
  CONSTRAINT "workflow_step_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workflow_step_pluginMethodId_fkey" FOREIGN KEY ("pluginMethodId") REFERENCES "plugin_method" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "workflow_step_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflow" ("id") ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
CREATE INDEX "workflow_step_pluginMethodId_idx" ON "workflow_step" ("pluginMethodId");
CREATE INDEX "workflow_step_workflowId_idx" ON "workflow_step" ("workflowId");
`;
