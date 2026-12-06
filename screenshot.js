// 保存先はブラウザのダウンロード設定に従う。
export async function saveScreenshot(canvas, sourceName, time) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('PNGに変換できませんでした');
  const link = document.createElement('a');
  link.download = `${sourceName.replace(/\.[^.]+$/, '')}_${time.replaceAll(':', '-')}.png`;
  link.href = URL.createObjectURL(blob);
  try {
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }
}
