"""Inference architecture from warlockor/trasn_classifier @ 03f218a."""
import torch
from torch import nn
from torchvision import models

class TrashClassifier(nn.Module):
    """
    垃圾分类模型：融合图片特征和重量特征
    """
    def __init__(self, num_trash_classes=4, num_bin_classes=3):
        super(TrashClassifier, self).__init__()

        # 使用预训练的ResNet作为图片特征提取器
        self.image_backbone = models.resnet50(weights=None)
        # 移除最后的分类层
        self.image_backbone = nn.Sequential(*list(self.image_backbone.children())[:-1])

        # 图片特征维度
        image_feature_dim = 2048

        # 重量特征处理
        self.weight_fc = nn.Sequential(
            nn.Linear(1, 64),
            nn.ReLU(),
            nn.Dropout(0.2),
            nn.Linear(64, 128),
            nn.ReLU(),
            nn.Dropout(0.2)
        )

        # 特征融合
        self.fusion_fc = nn.Sequential(
            nn.Linear(image_feature_dim + 128, 512),
            nn.ReLU(),
            nn.Dropout(0.3),
            nn.Linear(512, 256),
            nn.ReLU(),
            nn.Dropout(0.3)
        )

        # 分类头
        self.trash_classifier = nn.Linear(256, num_trash_classes)
        self.bin_classifier = nn.Linear(256, num_bin_classes)

    def forward(self, image, weight):
        # 提取图片特征
        image_features = self.image_backbone(image)
        image_features = image_features.view(image_features.size(0), -1)

        # 处理重量特征
        weight_features = self.weight_fc(weight.unsqueeze(1))

        # 特征融合
        combined_features = torch.cat([image_features, weight_features], dim=1)
        fused_features = self.fusion_fc(combined_features)

        # 分类
        trash_output = self.trash_classifier(fused_features)
        bin_output = self.bin_classifier(fused_features)

        return trash_output, bin_output
