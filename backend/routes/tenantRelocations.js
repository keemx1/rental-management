const express = require('express');
const { requireAuthActive, requireAdmin } = require('../middleware/auth');
const relocation = require('../services/tenantRelocation');

const router = express.Router();
router.use(requireAuthActive);

function statusFor(err) {
  const msg = String(err && err.message || '');
  if (/not found|does not exist/i.test(msg)) return 404;
  if (/already occupied|reserved|cross|different|not active|no active|finalized|live deposit|refused|confirmation|authorization|required|exceeds|duplicate|same property|DIFFERENT/i.test(msg)) return 400;
  return 400;
}

router.get('/available-units', async (req, res) => {
  try {
    const result = await relocation.availableUnits(req.query.tenant_id, req.query.tenant_code);
    res.json(result);
  } catch (err) {
    res.status(statusFor(err)).json({ error: err.message || 'Failed to load available units' });
  }
});

router.post('/preview', requireAdmin, async (req, res) => {
  try {
    const preview = await relocation.buildPreview(req.body);
    res.json({ preview });
  } catch (err) {
    res.status(statusFor(err)).json({ error: err.message || 'Failed to preview relocation' });
  }
});

router.post('/execute', requireAdmin, async (req, res) => {
  try {
    const result = await relocation.executeRelocation(req.body, req.user && req.user.username);
    res.json({ relocation: result });
  } catch (err) {
    const code = err && err.code === '23505'
      ? 'Duplicate relocation refused — this request has already been recorded.'
      : (err.message || 'Failed to execute relocation');
    res.status(statusFor(err)).json({ error: code });
  }
});

router.get('/', async (req, res) => {
  try {
    const relocations = await relocation.listRelocations(req.query);
    res.json({ relocations });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list relocations' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const record = await relocation.getRelocation(req.params.id);
    if (!record) return res.status(404).json({ error: 'Relocation not found' });
    res.json({ relocation: record });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load relocation' });
  }
});

module.exports = router;
