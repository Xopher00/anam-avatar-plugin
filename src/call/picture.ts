// What the supply takes, by its docs/architecture.md.
const PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const PICTURE_MAX_BYTES = 3_000_000;
const PICTURE_MAX_SIDE = 2_048;

export async function readPicture(file: File): Promise<{ faceImageBase64: string; faceImageType: string }> {
  let picture: Blob = file;
  if (file.size > PICTURE_MAX_BYTES || !PICTURE_TYPES.includes(file.type)) {
    const image = await createImageBitmap(file).catch(() => {
      throw new Error("This browser cannot open the picture. Use a PNG, JPEG or WebP file.");
    });
    const scale = Math.min(1, PICTURE_MAX_SIDE / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    picture = await new Promise((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The picture could not be converted."))), "image/jpeg", 0.92));
  }
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("The picture could not be read."));
    reader.readAsDataURL(picture);
  });
  return { faceImageBase64: url.slice(url.indexOf(",") + 1), faceImageType: picture.type };
}
