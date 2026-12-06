"""Local, single-image CPU worker for trusted trasn_classifier training checkpoints."""
import hashlib
import io
import logging
import math
import os
from pathlib import Path
import time

import psycopg
from psycopg.types.json import Jsonb

configured_weights = os.environ.get("AISCALE_CLASSIFIER_WEIGHTS")
WEIGHTS = (
    Path(configured_weights) if configured_weights
    else Path(__file__).resolve().parents[3] / "model" / "best_trash_classifier.pth"
)


class Predictor:
    def __init__(self, path):
        import torch
        from torchvision import transforms
        from model import TrashClassifier

        torch.set_num_threads(4)
        with path.open('rb') as stream:
            self.digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            stream.seek(0)
            # Private operator-provisioned file: upstream serializes sklearn encoders.
            checkpoint = torch.load(stream, map_location='cpu', weights_only=False)
        self.materials = [str(v).lower().replace('platic','plastic') for v in checkpoint['trash_encoder'].classes_]
        self.bins = [str(v).upper() for v in checkpoint['bin_encoder'].classes_]
        supported_materials = (['glass', 'paper', 'plastic'], ['glass', 'metal', 'paper', 'plastic'])
        if sorted(self.materials) not in supported_materials or sorted(self.bins) != ['120L', '240L', '660L']:
            raise ValueError('Incompatible classifier labels')
        state_dict = checkpoint['model_state_dict']
        material_outputs = state_dict['trash_classifier.weight'].shape[0]
        if material_outputs not in {len(self.materials), 4}:
            raise ValueError('Incompatible material output count')
        self.model = TrashClassifier(num_trash_classes=material_outputs).eval()
        self.model.load_state_dict(state_dict, strict=True)
        self.mean = float(checkpoint['weight_mean'])
        self.std = float(checkpoint['weight_std'])
        if not (math.isfinite(self.mean) and math.isfinite(self.std) and self.std > 0):
            raise ValueError('Invalid weight normalization')
        self.transform = transforms.Compose([transforms.Resize((224,224)), transforms.ToTensor(),
            transforms.Normalize([.485,.456,.406],[.229,.224,.225])])

    def predict(self, jpeg, grams):
        import torch
        from PIL import Image

        with Image.open(io.BytesIO(jpeg)) as image, torch.inference_mode():
            weight = torch.tensor([(grams / 1000 - self.mean) / self.std], dtype=torch.float32)
            trash, capacity = self.model(self.transform(image.convert('RGB')).unsqueeze(0), weight)
            if not torch.isfinite(trash).all() or not torch.isfinite(capacity).all():
                raise ValueError('Invalid prediction')
            # LabelEncoder assigns consecutive indices from zero. Some three-label checkpoints keep a fourth output.
            trash = trash[..., :len(self.materials)]
            return {'material':self.materials[trash.argmax().item()], 'bin':self.bins[capacity.argmax().item()]}


def process_one(db, predictor):
    with db.transaction():
        row = db.execute("""SELECT j.record_id,e.weight_g,photo.jpeg,e.metadata->>'photo_sha256'
            FROM classification_jobs j JOIN weighing_events e USING(record_id)
            JOIN weighing_evidence photo USING(record_id)
            WHERE j.state='pending' AND j.next_attempt<=now()
            ORDER BY j.next_attempt,j.created_at LIMIT 1 FOR UPDATE OF j SKIP LOCKED""").fetchone()
        if not row:
            return False
        record, grams, jpeg, digest = row
        try:
            if hashlib.sha256(jpeg).hexdigest() != digest:
                raise ValueError('Image digest mismatch')
            result = predictor.predict(jpeg, grams)
        except Exception:
            logging.exception('Inference failed for record %s',record)
            db.execute("""UPDATE classification_jobs SET attempts=attempts+1,
                next_attempt=now()+interval '30 seconds',
                state=CASE WHEN attempts>=2 THEN 'failed' ELSE 'pending' END WHERE record_id=%s""",(record,))
            return True
        # Lock after inference so a correction made while the model ran takes precedence.
        current_bin, current_waste = db.execute("""SELECT recognized_bin,waste_type FROM weighing_events
            WHERE record_id=%s FOR UPDATE""",(record,)).fetchone()
        if current_waste is None:
            db.execute('UPDATE weighing_events SET waste_type=%s WHERE record_id=%s',(result['material'],record))
        if current_bin is None:
            db.execute("""UPDATE weighing_events SET recognized_bin=b.id,
                bin_type=CASE WHEN b.tare_g<=weight_g THEN b.id END,
                tare_g=CASE WHEN b.tare_g<=weight_g THEN b.tare_g END
                FROM bin_types b WHERE record_id=%s AND b.id=%s""",(record,result['bin']))
        db.execute("""UPDATE classification_jobs SET state='done', attempts=attempts+1, prediction=%s,
            model_sha256=%s WHERE record_id=%s""",(Jsonb(result),predictor.digest,record))
        return True


def main():
    parent = os.getppid()
    signature = None
    predictor = None
    with psycopg.connect(os.environ['DATABASE_URL'], autocommit=True, client_encoding='UTF8') as db:
        while os.getppid()==parent:
            try:
                stat = WEIGHTS.stat()
                current = (stat.st_ino,stat.st_mtime_ns,stat.st_size)
            except FileNotFoundError:
                current = None
            if current != signature:
                predictor = None
                signature = current
                if current:
                    try:
                        predictor = Predictor(WEIGHTS)
                    except Exception:
                        logging.exception('Formal checkpoint could not be loaded')
            db.execute("""INSERT INTO classifier_health(singleton,ready) VALUES(true,%s)
                ON CONFLICT(singleton) DO UPDATE SET ready=excluded.ready,seen_at=now()""",(predictor is not None,))
            if predictor is None or not process_one(db,predictor):
                time.sleep(5)


if __name__=='__main__':
    main()
