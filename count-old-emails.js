import { google } from "googleapis";
import fs from "fs/promises";
import path from "path";
import readline from "readline";

// ---------------------------
// CONFIG
// ---------------------------
// Parse command-line arguments
const onlyEmailsWithAttachment = process.argv.includes('--with-attachments');
const calculateSize = process.argv.includes('--with-size');
const deleteEmails = process.argv.includes('--delete');

// Get years parameter (first non-flag argument)
const args = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
const years = args.length > 0 ? parseInt(args[0], 10) : null;

// Validate years parameter
if (!years || isNaN(years) || years <= 0) {
  console.error("\nError: Years parameter is required and must be a positive number.");
  console.error("\nUsage: node count-old-emails.js <years> [--with-attachments] [--with-size] [--delete]");
  console.error("\nExample: node count-old-emails.js 10");
  console.error("Example: node count-old-emails.js 14 --with-attachments --with-size");
  console.error("Example: node count-old-emails.js 10 --delete\n");
  process.exit(1);
}

// Calculate date N years ago
const dateYearsAgo = new Date();
dateYearsAgo.setFullYear(dateYearsAgo.getFullYear() - years);
const dateStr = dateYearsAgo.toISOString().split('T')[0].replace(/-/g, '/'); // Format: YYYY/MM/DD

// Build Gmail search query
let query = `before:${dateStr}`;
if (onlyEmailsWithAttachment) {
  query += ' has:attachment';
}
const QUERY = query;

const TOKEN_PATH = path.join(process.cwd(), "token.json");
const CREDENTIALS_PATH = path.join(process.cwd(), "client_secret_980452792656-cferh025q1q2e3fgloqic8ph1eumm65m.apps.googleusercontent.com.json");

// ---------------------------
// Load OAuth client
// ---------------------------
async function loadSavedCredentialsIfExists() {
  try {
    const content = await fs.readFile(TOKEN_PATH);
    const credentials = JSON.parse(content);
    return google.auth.fromJSON(credentials);
  } catch {
    return null;
  }
}

async function saveCredentials(client) {
  const payload = JSON.stringify({
    type: "authorized_user",
    client_id: client._clientId,
    client_secret: client._clientSecret,
    refresh_token: client.credentials.refresh_token
  });
  await fs.writeFile(TOKEN_PATH, payload);
}

async function authorize() {
  let client = await loadSavedCredentialsIfExists();
  if (client) return client;

  // Load OAuth client credentials
  const content = await fs.readFile(CREDENTIALS_PATH);
  const keys = JSON.parse(content).installed;
  const oAuth2Client = new google.auth.OAuth2(
    keys.client_id,
    keys.client_secret,
    "urn:ietf:wg:oauth:2.0:oob" // This will display the code on the page
  );

  // Use full gmail scope for delete purposes (gmail.modify doesn't allow permanent deletion)
  const scope = ["https://mail.google.com/"];

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: "offline",
    scope: scope,
    prompt: "consent" // Force consent screen to get refresh token
  });

  console.log("\n==========================================");
  console.log("STEP 1: Authorize this app");
  console.log("==========================================");
  console.log("\nVisit this URL in your browser:\n");
  console.log(authUrl);
  console.log("\n==========================================");
  console.log("STEP 2: Copy the authorization code");
  console.log("==========================================");
  console.log("\nAfter you authorize the app, Google will show you a page");
  console.log("with a code that looks like: 4/0AeanS...");
  console.log("Copy that ENTIRE code and paste it below.\n");

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  const code = await new Promise((resolve) => {
    rl.question("Enter the authorization code here: ", resolve);
  });
  rl.close();

  console.log("\nExchanging code for tokens...");
  const tokenResponse = await oAuth2Client.getToken(code);
  oAuth2Client.setCredentials(tokenResponse.tokens);
  await saveCredentials(oAuth2Client);
  console.log("Authorization successful! Token saved.\n");
  return oAuth2Client;
}

// ---------------------------
// Helper function to format bytes
// ---------------------------
function formatBytes(bytes) {
  if (bytes === 0) return "0 Bytes";
  const k = 1024;
  const sizes = ["Bytes", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + " " + sizes[i];
}

// ---------------------------
// Count emails via Gmail API
// ---------------------------
async function countOldEmails(auth) {
  const gmail = google.gmail({ version: "v1", auth });

  const filterText = onlyEmailsWithAttachment ? "with attachments " : "";
  const sizeText = calculateSize ? " (calculating size)" : "";
  console.log(`\nSearching for emails ${filterText}before: ${dateStr} (${years} years ago)${sizeText}\n`);

  let count = 0;
  let totalSize = 0;
  let messageIds = []; // Store message IDs if deletion is enabled
  let nextPageToken = null;
  const BATCH_SIZE = 50; // Smaller batches to avoid rate limits when fetching sizes

  do {
    const res = await gmail.users.messages.list({
      userId: "me",
      q: QUERY,
      maxResults: 500,
      pageToken: nextPageToken
    });

    const messages = res.data.messages || [];
    count += messages.length;
    
    // Store message IDs if deletion is enabled
    if (deleteEmails && messages.length > 0) {
      messageIds.push(...messages.map(msg => msg.id));
    }
    
    nextPageToken = res.data.nextPageToken;

    // If size calculation is enabled, fetch message sizes
    if (calculateSize && messages.length > 0) {
      // Process in smaller batches to avoid rate limits
      for (let i = 0; i < messages.length; i += BATCH_SIZE) {
        const batch = messages.slice(i, i + BATCH_SIZE);
        
        // Fetch message metadata in parallel for this batch
        const sizePromises = batch.map(msg => 
          gmail.users.messages.get({
            userId: "me",
            id: msg.id,
            format: "metadata",
            metadataHeaders: []
          }).then(res => res.data.sizeEstimate || 0)
          .catch(err => {
            // Silently handle errors for individual messages
            return 0;
          })
        );

        const sizes = await Promise.all(sizePromises);
        const batchSize = sizes.reduce((sum, size) => sum + size, 0);
        totalSize += batchSize;

        // Small delay between batches to avoid rate limits
        if (i + BATCH_SIZE < messages.length) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }

      console.log(`Progress: ${count} emails found, ${formatBytes(totalSize)} total size...`);
    } else {
      console.log("Progress:", count, "emails found...");
    }
  } while (nextPageToken);

  return { count, totalSize: calculateSize ? totalSize : null, messageIds };
}

// ---------------------------
// Delete emails via Gmail API
// ---------------------------
async function deleteEmailsBatch(auth, messageIds) {
  const gmail = google.gmail({ version: "v1", auth });
  const DELETE_BATCH_SIZE = 1000; // Gmail API allows up to 1000 IDs per batch delete
  let deletedCount = 0;
  let failedCount = 0;

  console.log(`\nDeleting ${messageIds.length} emails...\n`);

  // Process in batches
  for (let i = 0; i < messageIds.length; i += DELETE_BATCH_SIZE) {
    const batch = messageIds.slice(i, i + DELETE_BATCH_SIZE);
    
    try {
      await gmail.users.messages.batchDelete({
        userId: "me",
        requestBody: {
          ids: batch
        }
      });
      
      deletedCount += batch.length;
      console.log(`Progress: ${deletedCount} emails deleted...`);
      
      // Small delay between batches to avoid rate limits
      if (i + DELETE_BATCH_SIZE < messageIds.length) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    } catch (err) {
      console.error(`Error deleting batch: ${err.message}`);
      failedCount += batch.length;
    }
  }

  return { deletedCount, failedCount };
}

// ---------------------------
// Confirmation prompt
// ---------------------------
async function confirmDeletion(count) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  return new Promise((resolve) => {
    rl.question(`\n⚠️  WARNING: You are about to DELETE ${count.toLocaleString()} emails. This action cannot be undone!\n\nType 'DELETE' to confirm: `, (answer) => {
      rl.close();
      resolve(answer === 'DELETE');
    });
  });
}

// ---------------------------
// Run
// ---------------------------
authorize()
  .then(async (auth) => {
    const result = await countOldEmails(auth);
    return { auth, ...result };
  })
  .then(async ({ auth, count, totalSize, messageIds }) => {
    const filterText = onlyEmailsWithAttachment ? "with attachments " : "";
    console.log("\n==============================");
    console.log(`Emails ${filterText}older than ${years} years:`, count);
    if (calculateSize && totalSize !== null) {
      console.log(`Total size: ${formatBytes(totalSize)}`);
      console.log(`Total size (bytes): ${totalSize.toLocaleString()}`);
    }
    console.log("==============================\n");

    // If delete flag is enabled, ask for confirmation and delete
    if (deleteEmails && messageIds && messageIds.length > 0) {
      const confirmed = await confirmDeletion(count);
      if (confirmed) {
        const { deletedCount, failedCount } = await deleteEmailsBatch(auth, messageIds);
        console.log("\n==============================");
        console.log("DELETION COMPLETE");
        console.log("==============================");
        console.log(`Successfully deleted: ${deletedCount.toLocaleString()} emails`);
        if (failedCount > 0) {
          console.log(`Failed to delete: ${failedCount.toLocaleString()} emails`);
        }
        console.log("==============================\n");
      } else {
        console.log("\nDeletion cancelled.\n");
      }
    }
  })
  .catch(console.error);
