import { Injectable } from '@nestjs/common';
import { sql, type Insertable, type Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetOcrResponseDto } from 'src/dtos/ocr.dto.js';
import { SyncEntityType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { AssetOcrTable } from 'src/schema/tables/asset-ocr.table.js';

@Injectable()
export class OcrRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [DummyValue.UUID] })
  getById(id: string) {
    return this.db.selectFrom('asset_ocr').selectAll('asset_ocr').where('asset_ocr.id', '=', id).executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getByAssetId(id: string, options?: { isVisible?: boolean }) {
    const isVisible = options === undefined || options.isVisible;

    return this.db
      .selectFrom('asset_ocr')
      .selectAll('asset_ocr')
      .where('asset_ocr.assetId', '=', id)
      .$if(isVisible !== undefined, (qb) => qb.where('asset_ocr.isVisible', '=', isVisible!))
      .execute();
  }

  deleteAll() {
    return this.db.transaction().execute(async (trx: Kysely<DB>) => {
      if (process.env.IMMICH_MEDIA_BUCKET) {
        await trx.deleteFrom('asset_ocr').execute();
        await trx.deleteFrom('ocr_search').execute();
        await trx.updateTable('session_sync_checkpoint').set({ isPendingReset: true }).where('type', '=', SyncEntityType.AssetOcrV1).execute();
        return;
      }
      await sql`truncate ${sql.table('asset_ocr')}`.execute(trx);
      await sql`truncate ${sql.table('ocr_search')}`.execute(trx);
    });
  }

  @GenerateSql({
    params: [
      DummyValue.UUID,
      [
        {
          assetId: DummyValue.UUID,
          x1: DummyValue.NUMBER,
          y1: DummyValue.NUMBER,
          x2: DummyValue.NUMBER,
          y2: DummyValue.NUMBER,
          x3: DummyValue.NUMBER,
          y3: DummyValue.NUMBER,
          x4: DummyValue.NUMBER,
          y4: DummyValue.NUMBER,
          text: DummyValue.STRING,
          boxScore: DummyValue.NUMBER,
          textScore: DummyValue.NUMBER,
        },
      ],
      DummyValue.STRING,
    ],
  })
  upsert(assetId: string, ocrDataList: Insertable<AssetOcrTable>[], searchText: string) {
    if (process.env.IMMICH_MEDIA_BUCKET) {
      return this.db.transaction().execute(async (trx) => {
        await trx.deleteFrom('asset_ocr').where('assetId', '=', assetId).execute();
        if (ocrDataList.length === 0) {
          await trx.deleteFrom('ocr_search').where('assetId', '=', assetId).execute();
          return;
        }
        for (let i = 0; i < ocrDataList.length; i += 1000) {
          await trx
            .insertInto('asset_ocr')
            .values(ocrDataList.slice(i, i + 1000))
            .execute();
        }
        await trx
          .insertInto('ocr_search')
          .values({ assetId, text: searchText })
          .onConflict((oc) => oc.column('assetId').doUpdateSet({ text: searchText }))
          .execute();
      });
    }
    let query = this.db.with('deleted_ocr', (db) => db.deleteFrom('asset_ocr').where('assetId', '=', assetId));
    if (ocrDataList.length > 0) {
      (query as any) = query
        .with('inserted_ocr', (db) => db.insertInto('asset_ocr').values(ocrDataList))
        .with('inserted_search', (db) =>
          db
            .insertInto('ocr_search')
            .values({ assetId, text: searchText })
            .onConflict((oc) => oc.column('assetId').doUpdateSet((eb) => ({ text: eb.ref('excluded.text') }))),
        );
    } else {
      (query as any) = query.with('deleted_search', (db) => db.deleteFrom('ocr_search').where('assetId', '=', assetId));
    }

    return query.selectNoFrom(sql`1`.as('dummy')).execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, [], [], DummyValue.STRING] })
  async updateOcrVisibilities(
    assetId: string,
    visible: AssetOcrResponseDto[],
    hidden: AssetOcrResponseDto[],
    searchText: string,
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      if (visible.length > 0) {
        await trx
          .updateTable('asset_ocr')
          .set({ isVisible: true })
          .where(
            'asset_ocr.id',
            'in',
            visible.map((i) => i.id),
          )
          .execute();
      }

      if (hidden.length > 0) {
        await trx
          .updateTable('asset_ocr')
          .set({ isVisible: false })
          .where(
            'asset_ocr.id',
            'in',
            hidden.map((i) => i.id),
          )
          .execute();
      }

      await trx.updateTable('ocr_search').set({ text: searchText }).where('assetId', '=', assetId).execute();
    });
  }
}
