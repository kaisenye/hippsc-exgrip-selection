const express = require('express');
const cors = require('cors');
const path = require('path'); // Import path module

const client = require('./aws/dbClient');  // Import the DynamoDB client
const { bucketizeLengths, getAllItems, refreshTable, matchesSelections } = require('./utils/dynamoHelper');
const { checkFileExistsInS3, getPresignedUrl } = require('./aws/s3Client');

// Load environment variables from .env file
require('dotenv').config(); 

// Start loading the table as soon as the instance boots, so the first
// request does not pay the whole scan on its own.
refreshTable().catch((e) => console.error('Initial table load failed:', e));

// Set up the Express app
const app = express();

// Serve favicon
app.get('/favicon.ico', (req, res) => {
    res.sendFile(path.join(__dirname, 'favicon.ico'));
});

// Middleware to handle CORS (Cross-Origin Resource Sharing)
app.use(cors({
    origin: '*', // Allow requests from any origin
    methods: ['GET', 'POST'], // Allowed methods
    allowedHeaders: ['Content-Type', 'Authorization'], // Allowed headers
    credentials: true
}));

// Middleware to parse JSON request body
app.use(express.json());

// POST route for processing data ("/process-data/")
app.post('/process-data', async (req, res) => {
  try {
    const item = req.body || {};

    // The console always sends a spindle. Without one this would return the
    // whole table plus S3 links for every row.
    if (!item.spindle) {
      return res.status(400).json({ error: 'spindle is required' });
    }

    // Copy each match so the S3 URLs below never land in the shared cache.
    const result = (await getAllItems())
      .filter((row) => matchesSelections(row, item))
      .map((row) => ({ ...row }));

    if (result.length === 0) {
      return res.status(404).json({ message: "No items found matching the criteria." });
    }

    // Loop through each result and add the S3 file path
    const BUCKET_NAME = process.env.AWS_BUCKET_NAME;
    await Promise.all(result.map(async (currentItem) => {
      const stlPath = "3d-files/" + currentItem.spindle + "/" + currentItem.id + ".STL";
      const stepPath = "3d-files/" + currentItem.spindle + "/" + currentItem.id + ".step";

      // Check if the STL file exists
      const [stlExists, stepExists] = await Promise.all([
          checkFileExistsInS3(BUCKET_NAME, stlPath),
          checkFileExistsInS3(BUCKET_NAME, stepPath)
      ]);
  
      // If STL exists, generate presigned URL
      currentItem.stlFilePath = stlExists
          ? await getPresignedUrl(BUCKET_NAME, stlPath)
          : 'NA';
  
      // If STEP exists, generate presigned URL
      currentItem.stepFilePath = stepExists
          ? await getPresignedUrl(BUCKET_NAME, stepPath)
          : 'NA';
    }));

    if (result.length === 0) {
      return res.status(404).json({ message: "No items found matching the criteria in S3." });
    }

    // return the final result
    return res.json(result);

  } catch (error) {
    console.error("Error processing data:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});
  
// POST route returning the distinct available values for the NEXT field,
// given the choices made so far. Powers the progressive (Typeform) UI.
const ALLOWED_NEXT_FIELDS = [
  'spindle', 'length', 'toolType',
  'boreDiameter', 'thread', 'cuttingDiameter', 'edgeRadius'
];

app.post('/available-options', async (req, res) => {
  try {
    const { selections = {}, nextField } = req.body || {};

    if (!ALLOWED_NEXT_FIELDS.includes(nextField)) {
      return res.status(400).json({ error: `Invalid nextField: ${nextField}` });
    }

    const items = (await getAllItems()).filter((row) => matchesSelections(row, selections));

    let values;
    if (nextField === 'length') {
      values = bucketizeLengths(items.map((i) => i.length));
    } else {
      const distinct = [...new Set(
        items.map((i) => i[nextField]).filter((v) => v !== undefined && v !== null && v !== '')
      )];
      // numeric sub-specs sort numerically; spindle/toolType stay insertion order
      const numeric = distinct.every((v) => !Number.isNaN(Number(v)));
      values = numeric
        ? distinct.sort((a, b) => Number(a) - Number(b))
        : distinct;
    }

    return res.json({ field: nextField, values });
  } catch (error) {
    console.error('Error fetching available options:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Error handler middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).send('Something broke!');
});

// Start the server locally
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

module.exports = app;
