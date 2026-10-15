import test from 'node:test';
import assert from 'node:assert/strict';
import { dbNameFor } from '../../src/config/db.js';

test('an Atlas string without a database uses the ERP database, never "test"', () => {
  assert.equal(dbNameFor('mongodb+srv://erp:pw@cluster0.ab12c.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0', 'factory_erp'), 'factory_erp');
  assert.equal(dbNameFor('mongodb+srv://erp:pw@cluster0.ab12c.mongodb.net', 'factory_erp'), 'factory_erp');
  assert.equal(dbNameFor('mongodb+srv://erp:p%40ss@cluster0.ab12c.mongodb.net/', 'factory_erp'), 'factory_erp');
});

test('a database named in the string always wins', () => {
  assert.equal(dbNameFor('mongodb+srv://erp:pw@cluster0.ab12c.mongodb.net/factory_erp?retryWrites=true', 'x'), 'factory_erp');
  assert.equal(dbNameFor('mongodb://localhost:27017/factory_erp?replicaSet=rs0&directConnection=true', 'x'), 'factory_erp');
  assert.equal(dbNameFor('mongodb://127.0.0.1:27017,127.0.0.1:27018/plant_two?replicaSet=rs0', 'x'), 'plant_two');
});

import { withDatabase } from '../../src/config/env.js';

test('MONGO_URI from Atlas gets the ERP database put in it; named ones are untouched', () => {
  assert.equal(withDatabase('mongodb+srv://erp:pw@cluster0.ab12c.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0', 'factory_erp'),
    'mongodb+srv://erp:pw@cluster0.ab12c.mongodb.net/factory_erp?retryWrites=true&w=majority&appName=Cluster0&authSource=admin');
  assert.equal(withDatabase('mongodb+srv://erp:pw@cluster0.ab12c.mongodb.net', 'factory_erp'), 'mongodb+srv://erp:pw@cluster0.ab12c.mongodb.net/factory_erp?authSource=admin');
  assert.equal(withDatabase('mongodb://localhost:27017', 'factory_erp'), 'mongodb://localhost:27017/factory_erp');
  const named = 'mongodb+srv://erp:pw@cluster0.ab12c.mongodb.net/factory_erp?retryWrites=true&w=majority';
  assert.equal(withDatabase(named, 'x'), named);
  const authed = 'mongodb+srv://erp:pw@cluster0.ab12c.mongodb.net/?authSource=admin';
  assert.equal(withDatabase(authed, 'factory_erp'), 'mongodb+srv://erp:pw@cluster0.ab12c.mongodb.net/factory_erp?authSource=admin');
});
