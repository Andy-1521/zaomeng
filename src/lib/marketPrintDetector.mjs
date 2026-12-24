import { parentPort } from 'node:worker_threads';
import runtime from '@techstark/opencv-js';

const cv = await runtime;

function detect({ data, width, height, limit }) {
  const image = cv.matFromArray(height, width, cv.CV_8UC1, data);
  const mask = new cv.Mat();
  const keys = new cv.KeyPointVector();
  const matrix = new cv.Mat();
  const detector = new cv.KAZE(false, false, 0.0005);
  try {
    detector.detectAndCompute(image, mask, keys, matrix);
    const indices = Array.from({ length: keys.size() }, (_, i) => ({ i, key: keys.get(i) }));
    if (indices.length > limit) {
      indices.sort((a, b) => b.key.response - a.key.response);
      indices.length = limit;
    }
    const descriptors = new Float32Array(indices.length * matrix.cols);
    const points = indices.map(({ i, key }, j) => {
      descriptors.set(matrix.data32F.subarray(i * matrix.cols, (i + 1) * matrix.cols), j * matrix.cols);
      return key.pt;
    });
    return { points, descriptors, columns: matrix.cols, width, height };
  } finally {
    detector.delete(); matrix.delete(); keys.delete(); mask.delete(); image.delete();
  }
}

parentPort.on('message', request => {
  try {
    const result = detect(request);
    parentPort.postMessage({ id: request.id, result }, [result.descriptors.buffer]);
  } catch (error) {
    parentPort.postMessage({ id: request.id, error: new Error(String(error)) });
  }
});
