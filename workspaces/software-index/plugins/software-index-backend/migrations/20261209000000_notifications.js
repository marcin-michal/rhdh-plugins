/*
 * Copyright Red Hat, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

exports.up = async function up(knex) {
  await knex.schema.createTable('notification_policy', table => {
    table.integer('id').primary();
    table.boolean('enabled').notNullable();
    table.integer('version').notNullable();
    table.string('last_cutoff').nullable();
    table.string('effective_from').nullable();
  });
  await knex('notification_policy').insert({
    id: 1,
    version: 0,
    enabled: false,
  });

  await knex.schema.createTable('notification_preference', table => {
    table.text('user_ref').notNullable();
    table.text('target_key').notNullable();
    table.string('preference').notNullable();
    table.primary(['user_ref', 'target_key']);
    table.index(['target_key', 'preference']);
  });

  await knex.schema.createTable('notification_checkpoint', table => {
    table.text('key').primary();
    table.integer('revision').notNullable();
    table.text('grade_source').nullable();
    table.index(['grade_source']);
    table.string('observed_at').notNullable();
    table.text('state').notNullable();
  });

  await knex.schema.createTable('notification_event', table => {
    table.string('id', 64).primary();
    table.text('logical_key').notNullable();
    table.string('kind').notNullable();
    table.text('target_key').notNullable();
    table.text('payload').notNullable();
    table.string('detected_at').notNullable();
    table.integer('policy_version').notNullable();
    table.string('suppression').nullable();
    table.index(['policy_version', 'detected_at']);
  });

  await knex.schema.createTable('notification_edition', table => {
    table.uuid('id').primary();
    table.text('user_ref').notNullable();
    table.string('cutoff').notNullable();
    table.integer('policy_version').notNullable();
    table.string('status').notNullable();
    table.uuid('claim').nullable();
    table.string('due_at').nullable();
    table.string('submitted_at').nullable();
    table.string('accepted_at').nullable();
    table.text('remote_id').nullable();
    table.unique(['user_ref', 'cutoff']);
    table.index(['status', 'due_at']);
  });

  await knex.schema.createTable('notification_unresolved_member', table => {
    table
      .string('event_id', 64)
      .notNullable()
      .references('id')
      .inTable('notification_event');
    table.text('source_member_ref').notNullable();
    table.text('reasons').notNullable();
    table.primary(['event_id', 'source_member_ref']);
    table.index(['source_member_ref']);
  });

  await knex.schema.createTable('notification_item', table => {
    table
      .string('event_id', 64)
      .notNullable()
      .references('id')
      .inTable('notification_event');
    table.text('user_ref').notNullable();
    table.text('reasons').notNullable();
    table.string('status').notNullable();
    table.text('suppression').nullable();
    table
      .uuid('edition_id')
      .nullable()
      .references('id')
      .inTable('notification_edition');
    table.primary(['event_id', 'user_ref']);
    table.index(['status', 'user_ref']);
    table.index(['edition_id', 'status']);
  });
};

exports.down = async function down(knex) {
  for (const name of [
    'item',
    'unresolved_member',
    'edition',
    'event',
    'checkpoint',
    'preference',
    'policy',
  ]) {
    await knex.schema.dropTable(`notification_${name}`);
  }
};
