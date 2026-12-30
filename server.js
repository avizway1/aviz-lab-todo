// The API of the Aviz to-do app. The tasks are kept in Amazon DynamoDB.
//
// nginx serves the web pages and hands everything under /api/ to this program
// (see nginx/default.conf).
//
//   DDB_ENDPOINT set    -> DynamoDB Local, for a test on your laptop (compose.yaml)
//   DDB_ENDPOINT unset  -> the real Amazon DynamoDB, with the rights of the task role

const express = require('express');
const path = require('path');
const { randomUUID } = require('crypto');

const {
  DynamoDBClient,
  CreateTableCommand,
  DescribeTableCommand,
  waitUntilTableExists
} = require('@aws-sdk/client-dynamodb');

const {
  DynamoDBDocumentClient,
  paginateScan,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand
} = require('@aws-sdk/lib-dynamodb');

/* ---------------------------------------------------------------
   Settings
   --------------------------------------------------------------- */

const PORT = process.env.PORT || 3000;
// Only nginx, in the same container, may call this program.
const HOST = process.env.HOST || '127.0.0.1';
const TABLE = process.env.DDB_TABLE || 'aviz-lab-todo';
const ENDPOINT = process.env.DDB_ENDPOINT || '';
const REGION = process.env.AWS_REGION || 'ap-south-1';

// A container runs in UTC. Without a time zone, "due today" would be wrong in
// India from midnight until half past five in the morning.
const TIME_ZONE = process.env.TIME_ZONE || 'Asia/Kolkata';

// A task is "due soon" when so many days, or fewer, are left.
const DUE_SOON_DAYS = 3;

const MAX_TITLE = 120;
const MAX_DESCRIPTION = 1000;

/* ---------------------------------------------------------------
   DynamoDB
   --------------------------------------------------------------- */

const config = { region: REGION };
if (ENDPOINT) {
  config.endpoint = ENDPOINT;
  // DynamoDB Local does not check who calls. The SDK wants a key anyway, so it
  // gets two words that open nothing.
  config.credentials = { accessKeyId: 'local', secretAccessKey: 'local' };
}

const client = new DynamoDBClient(config);

// The document client turns normal JavaScript objects into the format of
// DynamoDB and back, so that nobody has to write { "title": { "S": "..." } }.
const ddb = DynamoDBDocumentClient.from(client);

// Only the key is declared. Title, date and status are written with each item.
async function createTable() {
  try {
    await client.send(new DescribeTableCommand({ TableName: TABLE }));
    return; // already there
  } catch (err) {
    if (err.name !== 'ResourceNotFoundException') throw err;
  }

  console.log(`Creating the table "${TABLE}"...`);
  await client.send(new CreateTableCommand({
    TableName: TABLE,
    AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
    BillingMode: 'PAY_PER_REQUEST'
  }));
  await waitUntilTableExists({ client, maxWaitTime: 120 }, { TableName: TABLE });
}

async function getTask(id) {
  const { Item } = await ddb.send(new GetCommand({ TableName: TABLE, Key: { id } }));
  return Item;
}

// Changes only the given fields. "status" is a reserved word in DynamoDB, so
// every name goes in as a placeholder with a #. The condition matters: without
// it, an update of a deleted task would create a new, half empty one.
async function updateTask(id, fields) {
  const keys = Object.keys(fields);
  try {
    const { Attributes } = await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: { id },
      UpdateExpression: 'SET ' + keys.map((k) => `#${k} = :${k}`).join(', '),
      ConditionExpression: 'attribute_exists(id)',
      ExpressionAttributeNames: Object.fromEntries(keys.map((k) => ['#' + k, k])),
      ExpressionAttributeValues: Object.fromEntries(keys.map((k) => [':' + k, fields[k]])),
      ReturnValues: 'ALL_NEW'
    }));
    return Attributes;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return undefined;
    throw err;
  }
}

/* ---------------------------------------------------------------
   Dates and checks
   --------------------------------------------------------------- */

const dayFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
});

// Today as YYYY-MM-DD, in the time zone of the users. It is put together from
// its parts, because the small Node.js of Alpine Linux knows only US dates.
function today() {
  const part = Object.fromEntries(dayFormat.formatToParts(new Date()).map((p) => [p.type, p.value]));
  return `${part.year}-${part.month}-${part.day}`;
}

function daysUntil(dueDate) {
  return Math.round((Date.parse(dueDate) - Date.parse(today())) / 86400000);
}

// 2026-02-31 looks like a date, and JavaScript quietly makes 3 March of it. So
// the date must come back unchanged.
function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return !isNaN(date) && date.toISOString().startsWith(value);
}

// Adds what the page needs and the table does not keep.
function decorate(task) {
  const days = daysUntil(task.dueDate);
  const open = task.status !== 'completed';
  return {
    ...task,
    daysLeft: days,
    isOverdue: open && days < 0,
    isDueSoon: open && days >= 0 && days <= DUE_SOON_DAYS
  };
}

// Reads the known fields from a request, and says what is wrong with them.
function readFields(body = {}) {
  const fields = {};

  if (body.title !== undefined) {
    fields.title = String(body.title ?? '').trim();
    if (!fields.title) return { error: 'The title cannot be empty' };
    if (fields.title.length > MAX_TITLE) return { error: `The title can have at most ${MAX_TITLE} characters` };
  }
  if (body.description !== undefined) {
    fields.description = String(body.description ?? '').trim();
    if (fields.description.length > MAX_DESCRIPTION) return { error: `The description can have at most ${MAX_DESCRIPTION} characters` };
  }
  if (body.dueDate !== undefined) {
    if (!isValidDate(body.dueDate)) return { error: 'The due date must be a real date, YYYY-MM-DD' };
    fields.dueDate = body.dueDate;
  }
  if (body.status !== undefined) {
    if (body.status !== 'pending' && body.status !== 'completed') return { error: 'The status must be "pending" or "completed"' };
    fields.status = body.status;
  }
  return { fields };
}

/* ---------------------------------------------------------------
   The API
   --------------------------------------------------------------- */

const app = express();
app.disable('x-powered-by');
app.use(express.json());
// Only for "npm start" without nginx. In the container nginx serves the pages.
app.use(express.static(path.join(__dirname, 'public')));

const notFound = (res) => res.status(404).json({ error: 'Task not found' });

// All tasks, or ?status=pending, or ?status=completed
app.get('/api/tasks', async (req, res) => {
  // A scan reads the whole table. That is fine for a to-do list. A big table
  // would need a query on an index. One answer has at most 1 MB, so the scan
  // goes on page by page.
  const tasks = [];
  for await (const page of paginateScan({ client: ddb }, { TableName: TABLE })) {
    tasks.push(...(page.Items || []));
  }

  const { status } = req.query;
  const wanted = status === 'pending' || status === 'completed'
    ? tasks.filter((t) => t.status === status)
    : tasks;

  wanted.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  res.json(wanted.map(decorate));
});

app.get('/api/tasks/:id', async (req, res) => {
  const task = await getTask(req.params.id);
  return task ? res.json(decorate(task)) : notFound(res);
});

// A new task always starts as "pending".
app.post('/api/tasks', async (req, res) => {
  const { fields, error } = readFields(req.body);
  if (error) return res.status(400).json({ error });
  if (!fields.title) return res.status(400).json({ error: 'A title is needed' });
  if (!fields.dueDate) return res.status(400).json({ error: 'A due date is needed, YYYY-MM-DD' });

  const task = {
    id: randomUUID(), // DynamoDB does not count 1, 2, 3 for you
    title: fields.title,
    description: fields.description || '',
    dueDate: fields.dueDate,
    status: 'pending',
    createdAt: new Date().toISOString()
  };
  await ddb.send(new PutCommand({ TableName: TABLE, Item: task }));
  res.status(201).json(decorate(task));
});

app.put('/api/tasks/:id', async (req, res) => {
  const { fields, error } = readFields(req.body);
  if (error) return res.status(400).json({ error });
  if (!Object.keys(fields).length) return res.status(400).json({ error: 'Nothing to change' });

  const task = await updateTask(req.params.id, fields);
  return task ? res.json(decorate(task)) : notFound(res);
});

// The checkbox: pending -> completed, and back.
app.patch('/api/tasks/:id/toggle', async (req, res) => {
  const old = await getTask(req.params.id);
  if (!old) return notFound(res);

  const task = await updateTask(old.id, { status: old.status === 'completed' ? 'pending' : 'completed' });
  return task ? res.json(decorate(task)) : notFound(res);
});

app.delete('/api/tasks/:id', async (req, res) => {
  // Deleting something that is not there is no error in DynamoDB. ALL_OLD
  // returns what was deleted, so we can see if there was anything.
  const { Attributes } = await ddb.send(new DeleteCommand({
    TableName: TABLE, Key: { id: req.params.id }, ReturnValues: 'ALL_OLD'
  }));
  return Attributes ? res.json({ message: 'Task deleted', task: Attributes }) : notFound(res);
});

app.use('/api', (req, res) => res.status(404).json({ error: 'No such address' }));

// Every error ends here. The reader of the page gets a short sentence, the log
// gets the reason: with a missing right, for example, AccessDeniedException.
app.use((err, req, res, next) => {
  if (err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: 'The request could not be read' });
  }
  console.error(`${req.method} ${req.path} failed: ${err.name}: ${err.message}`);
  res.status(500).json({ error: 'The database did not answer' });
});

/* ---------------------------------------------------------------
   Start and stop
   --------------------------------------------------------------- */

async function start() {
  // On a laptop, DynamoDB Local may still be starting. So try for a minute.
  for (let attempt = 1; ; attempt++) {
    try {
      await createTable();
      break;
    } catch (err) {
      if (attempt >= 30) throw err;
      console.log(`Waiting for DynamoDB, attempt ${attempt}: ${err.name}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  const server = app.listen(PORT, HOST, (err) => {
    if (err) throw err;
    console.log(`API on ${HOST}:${PORT}, table "${TABLE}", ${ENDPOINT || `Amazon DynamoDB in ${REGION}`}, ${TIME_ZONE}`);
  });

  // Finish the open requests, then go.
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}

start().catch((err) => {
  console.error(`The API could not start: ${err.name}: ${err.message}`);
  process.exit(1);
});
