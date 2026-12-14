/**
 * Migration to add the `type` column to cameras
 *
 * The `type` column was used by 20251109000000_add_rtsp_camera_support.js
 * but was never created by any migration, so fresh installs failed with
 * "SQLITE_ERROR: no such column: type" (see issue #7).
 *
 * - Existing rows get type = 'onvif' (the only camera type before RTSP support),
 *   so the RTSP migration keeps them instead of filtering them out.
 * - Databases that already have the column (e.g. added manually during
 *   development) are left untouched.
 */

exports.up = async function(knex) {
  const hasType = await knex.schema.hasColumn('cameras', 'type');
  if (hasType) {
    return;
  }

  await knex.schema.table('cameras', table => {
    table.string('type').notNullable().defaultTo('onvif');
  });
};

exports.down = async function(knex) {
  const hasType = await knex.schema.hasColumn('cameras', 'type');
  if (!hasType) {
    return;
  }

  await knex.schema.table('cameras', table => {
    table.dropColumn('type');
  });
};
