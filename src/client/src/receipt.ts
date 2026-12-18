export type ReturnItem = { id: string; flag: string; mode: 'preview' | 'live'; date: string }
export function receiptText(items: ReturnItem[], mode: 'preview' | 'live') {
  return `My Christmas returns ${mode === 'preview' ? '(story preview)' : '(confirmed by me)'}\n\n${items.map(item => `✓ ${item.flag}`).join('\n')}\n\n“Have you opened the packaging?”\n“I have.”\n“No problem. We take these resolutions back all year round.”\n\nRefund method: My time and joy, back to me.\nSpatius · Christmas Returns Department\nhttps://spatius-christmas-returns-demo.vercel.app`
}
export async function createReceiptImage(items: ReturnItem[], mode: 'preview' | 'live'): Promise<Blob> {
  await document.fonts.ready
  const canvas = document.createElement('canvas'); canvas.width = 1080
  const ctx = canvas.getContext('2d'); if (!ctx) throw new Error('Canvas unavailable')
  const font = '"DM Sans", "Arial", "Microsoft YaHei", sans-serif'
  const wrap = (text: string, width: number) => {
    const lines: string[] = []; let line = ''
    for (const word of text.split(/(?<=\s)|(?=[\u4e00-\u9fff])/u)) {
      if (ctx.measureText(line + word).width > width && line) { lines.push(line.trim()); line = word }
      else line += word
    }
    if (line) lines.push(line.trim()); return lines
  }
  ctx.font = `32px ${font}`
  const wrapped = items.map(item => wrap(item.flag, 650))
  const bodyHeight = wrapped.reduce((height, lines) => height + lines.length * 46 + 35, 0)
  canvas.height = Math.max(1440, 1100 + bodyHeight)
  ctx.fillStyle = '#123a31'; ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#fffcf4'; ctx.fillRect(90, 75, 900, canvas.height - 150)
  ctx.textAlign = 'center'; ctx.fillStyle = '#b32f35'; ctx.font = `74px ${font}`; ctx.fillText('✳', 540, 190)
  ctx.fillStyle = '#24483c'; ctx.font = `21px ${font}`; ctx.fillText('SPATIUS · CHRISTMAS RETURNS', 540, 250)
  ctx.font = `bold 54px ${font}`; ctx.fillText('My approved returns', 540, 334)
  ctx.fillStyle = '#68786f'; ctx.font = `23px ${font}`; ctx.fillText(mode === 'preview' ? 'STORY PREVIEW RECEIPT' : 'CONFIRMED BY YOU', 540, 385)
  const rule = (y: number) => { ctx.strokeStyle = '#b5bbb2'; ctx.setLineDash([6, 8]); ctx.beginPath(); ctx.moveTo(155, y); ctx.lineTo(925, y); ctx.stroke(); ctx.setLineDash([]) }
  rule(430); ctx.textAlign = 'left'; ctx.font = `26px ${font}`
  ctx.fillText(`DATE         ${new Date().toLocaleDateString('en-US', {month:'short',day:'numeric',year:'numeric'})}`, 170, 490)
  ctx.fillText('RETURNING    Unnecessary pressure', 170, 540); rule(580)
  let y = 645
  wrapped.forEach(lines => { ctx.fillStyle = '#24483c'; ctx.font = `bold 32px ${font}`; ctx.fillText('✓', 170, y); ctx.font = `32px ${font}`; lines.forEach(line => { ctx.fillText(line, 225, y); y += 46 }); y += 35 })
  y = Math.max(y + 50, canvas.height - 550)
  ctx.save(); ctx.translate(730, y); ctx.rotate(-0.12); ctx.strokeStyle = '#b32f35'; ctx.lineWidth = 4; ctx.strokeRect(-140, -50, 280, 100); ctx.fillStyle = '#b32f35'; ctx.textAlign = 'center'; ctx.font = `bold 36px ${font}`; ctx.fillText('APPROVED', 0, 12); ctx.restore()
  const quoteY = canvas.height - 355; rule(quoteY - 65); ctx.textAlign = 'center'; ctx.fillStyle = '#24483c'; ctx.font = `bold 31px ${font}`
  ctx.fillText('“No problem. We take these resolutions', 540, quoteY)
  ctx.fillText('back all year round.”', 540, quoteY + 44)
  ctx.font = `24px ${font}`; ctx.fillText('REFUND METHOD: Your time and joy, back to you.', 540, quoteY + 103)
  let x = 350; for (let i = 0; i < 55; i++) { const width = [3, 6, 2, 4, 2, 7, 3][i % 7]; ctx.fillRect(x, quoteY + 140, width, 40); x += width + 3 }
  ctx.font = `18px ${font}`; ctx.fillText('NOT A FAILURE. JUST A RETURN.', 540, quoteY + 220)
  ctx.fillStyle = '#68786f'; ctx.font = `16px ${font}`; ctx.fillText('spatius-christmas-returns-demo.vercel.app', 540, quoteY + 250)
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Image export failed')), 'image/png'))
}
